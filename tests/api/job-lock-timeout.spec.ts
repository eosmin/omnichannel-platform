import { randomUUID } from 'node:crypto'

import { type Job, Queue, QueueEvents, Worker } from 'bullmq'
import { Redis } from 'ioredis'

import { JobContext, PrismaService } from '@platform/core/database'
import { connectionUrls, ensureStore, type OwnerClient } from '@platform/core/database-testing'
import { isLockTimeoutError, JobLockTimeout } from '@platform/core/errors'

import { REDIS_URL } from '../../apps/api/src/testing/test-env'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

// What a job does when another transaction holds a lock it needs. Before, the worker had no `lock_timeout`: a job waited for as long as the
// lock lasted (a person's request that stalled held it, and the job held its connection and its slot of the queue with it). Now every
// transaction that JobContext opens gives up after JobLockTimeout, the job fails with 55P03 and its queue tries it again. Real Postgres, as
// the role of the worker (platform_worker) with the guard of the context on, and a real BullMQ queue for the retry.
const SHORT_MS = 1_500

describe('the wait of a job for a lock', () => {
  const prefix = newRunPrefix()
  const owner: OwnerClient = ownerClient()
  const prisma = new PrismaService({
    databaseUrl: connectionUrls().worker,
    requireContext: true,
    poolSize: 8
  })
  let storeA: string
  let storeB: string
  let organizationA: string

  beforeAll(async () => {
    const orgA = await owner.organization.create({
      data: { name: `${prefix}-a`, slug: `${prefix}-a` }
    })
    const orgB = await owner.organization.create({
      data: { name: `${prefix}-b`, slug: `${prefix}-b` }
    })
    organizationA = orgA.id
    storeA = (await ensureStore(owner, orgA.id, `${prefix}-a`)).id
    storeB = (await ensureStore(owner, orgB.id, `${prefix}-b`)).id
  })

  afterAll(async () => {
    await cleanUp(owner, prefix)
    await prisma.onModuleDestroy()
    await owner.$disconnect()
  })

  // Holds an advisory lock in a transaction of its own (the owner connection, outside any job) until `release` is called, the way a
  // request that stalled holds it. Resolves when the lock is held.
  async function hold(key: string): Promise<{ release: () => Promise<void> }> {
    let release!: () => void
    const released = new Promise<void>(resolve => (release = resolve))
    let held!: () => void
    const isHeld = new Promise<void>(resolve => (held = resolve))
    // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
    const finished = owner.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
        held()
        await released
      },
      { timeout: 60_000, maxWait: 10_000 }
    )
    await isHeld
    return {
      release: async () => {
        release()
        await finished
      }
    }
  }

  // The work of a job that needs the lock: one transaction in the context of its store, as the jobs of the worker do
  function jobNeeding(jobs: JobContext, storeId: string, key: string): Promise<string> {
    return jobs.forStore(storeId, () =>
      prisma.transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
        return 'done'
      })
    )
  }

  it('opens every kind of unit of work with the limit of the app, as the database reports it', async () => {
    const jobs = new JobContext(prisma)
    const setting = (): Promise<string> =>
      prisma.client.$queryRaw<
        { value: string }[]
      >`SELECT current_setting('lock_timeout') AS value`.then(rows => rows[0]?.value ?? 'none')
    const user = (
      await owner.user.create({ data: { email: `${prefix}@example.test`, name: prefix } })
    ).id

    const seen = await Promise.all([
      jobs.forStore(storeA, setting),
      jobs.forOrganization(organizationA, setting),
      jobs.inOrganization(organizationA, setting),
      jobs.forUser(user, setting)
    ])

    expect(seen).toEqual(Array(4).fill(JobLockTimeout.SQL))
    // Outside a context nothing is set: the limit belongs to the transaction, not to the connection (PgBouncer in transaction mode)
    const outside = await prisma.withoutTenantContext(
      'reads the setting of a connection that no job opened',
      setting
    )
    expect(outside).not.toBe(JobLockTimeout.SQL)
    expect(outside).toBe('0')
  })

  it('takes the value the app gives, and keeps it under the time the transaction has', async () => {
    const seven = new JobContext(prisma, 7_000)
    const read = (): Promise<string> =>
      prisma.client.$queryRaw<
        { value: string }[]
      >`SELECT current_setting('lock_timeout') AS value`.then(rows => rows[0]?.value ?? 'none')

    expect(await seven.forStore(storeA, read)).toBe('7s')
    // A transaction of 5 s cannot wait 20 s for a lock: the wait ends one second before the transaction does
    expect(await new JobContext(prisma, 20_000).forStore(storeA, read, { timeout: 5_000 })).toBe(
      '4s'
    )
  })

  it('fails with 55P03 within the limit and not after the lock is released, and a job of another store runs meanwhile', async () => {
    const key = `${prefix}:held`
    const lock = await hold(key)
    const jobs = new JobContext(prisma, SHORT_MS)
    const startedAt = Date.now()

    const blocked = jobNeeding(jobs, storeA, key).then(
      () => ({ outcome: 'done' as const, ms: Date.now() - startedAt }),
      (error: unknown) => ({ outcome: 'failed' as const, error, ms: Date.now() - startedAt })
    )
    // The control: a job of the same queue, for another store, while the first one waits for its lock
    await new Promise(resolve => setTimeout(resolve, 300))
    const controlStartedAt = Date.now()
    const control = await jobNeeding(jobs, storeB, `${prefix}:free`)
    const controlMs = Date.now() - controlStartedAt
    const result = await blocked
    await lock.release()

    expect(control).toBe('done')
    expect(controlMs).toBeLessThan(SHORT_MS / 2)
    expect(result.outcome).toBe('failed')
    if (result.outcome === 'failed') expect(isLockTimeoutError(result.error)).toBe(true)
    expect(result.ms).toBeGreaterThanOrEqual(SHORT_MS - 200)
    expect(result.ms).toBeLessThan(SHORT_MS + 3_000)
    // The connection of the waiting job went back to the pool: no backend is left waiting for the lock
    const [waiting] = await owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
    expect(Number(waiting?.n)).toBe(0)
  })

  it('has the queue try the job again after the 55P03, and the second attempt finishes once the lock is free', async () => {
    const name = `lock-timeout-${randomUUID()}`
    const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
    const queue = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'fixed', delay: 200 },
        removeOnComplete: true,
        removeOnFail: true
      }
    })
    const events = new QueueEvents(name, { connection: connection.duplicate() })
    const key = `${prefix}:retry`
    const lock = await hold(key)
    const jobs = new JobContext(prisma, SHORT_MS)
    const errors: unknown[] = []
    const worker = new Worker(
      name,
      async (job: Job) => {
        try {
          return await jobNeeding(jobs, storeA, key)
        } catch (error) {
          errors.push(error)
          // The lock is free for the second attempt, as it is when the request that held it ends
          if (job.attemptsMade === 0) await lock.release()
          throw error
        }
      },
      { connection: connection.duplicate(), concurrency: 2 }
    )
    try {
      await events.waitUntilReady()
      const job = await queue.add('needs-lock', {})
      const result: unknown = await job.waitUntilFinished(events, 30_000)

      expect(result).toBe('done')
      expect(errors).toHaveLength(1)
      expect(isLockTimeoutError(errors[0])).toBe(true)
    } finally {
      await lock.release().catch(() => undefined)
      await worker.close()
      await events.close()
      await queue.obliterate({ force: true })
      await queue.close()
      await connection.quit()
    }
  }, 60_000)
})
