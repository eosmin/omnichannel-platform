import { randomBytes, randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import Redis from 'ioredis'
import type { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_TEXT,
  CredentialCipher,
  customerFiscalDataAad,
  fiscalIssuerCredentialsAad,
  isBoundSealed,
  SealedPurposes,
  sealedAad
} from '@platform/core/crypto'
import { JobContext } from '@platform/core/database'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import { readRememberedKeyState } from '@platform/core/http'
import { FiscalResealService } from '@platform/fiscal/runtime'

import type { SweepArgs } from '../../apps/worker/src/cli/sealed-sweep.args'
import { sweepPorts } from '../../apps/worker/src/cli/sealed-sweep.ports'
import { runSealedSweep, type SweepExit } from '../../apps/worker/src/cli/sealed-sweep.runner'
import {
  DATABASE_IDENTITY_SQL,
  type DatabaseIdentity,
  sealedSweepPreflight,
  sealedSweepVerdict
} from '../../apps/worker/src/cli/sealed-sweep.verdict'
import { CredentialsResealService } from '../../apps/worker/src/credentials/credentials-reseal.service'
import { FinanceReconcileScheduler } from '../../apps/worker/src/schedulers/finance-reconcile.scheduler'
import { REDIS_URL } from '../../libs/core/redis/src/testing/test-env'
import { createCustomer } from '../builders/customer'
import { createWebhook } from '../builders/webhook'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { withoutBoundCheck } from '../helpers/sealed-fixture'
import { createGuardedWorkerPrisma, onWorkerDatabase } from '../helpers/worker-db'

// `pnpm sealed:sweep` against the real database, as the ROLE OF THE WORKER and with the services the worker uses at night. The organizations of
// this suite have NO books, which is what the nightly job of the fiscal values never reaches.
describe('The sweep of the sealed values on demand', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  const key = randomBytes(32)
  const cipher = new CredentialCipher(key, undefined, { bindStored: true })
  // A value as it was written before the binding
  const unbound = new CredentialCipher(key)
  const SECRET = 'sweep-secret-value-QQQ'
  const lines: string[] = []
  const logger = {
    setContext: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined
  } as unknown as PinoLogger

  const COLUMNS = [
    { table: 'webhooks', column: 'secret', nullable: false },
    { table: 'customer_fiscal_data', column: 'data_encrypted', nullable: false },
    { table: 'fiscal_issuers', column: 'credentials_encrypted', nullable: true }
  ] as const

  const redis = new Redis(REDIS_URL)
  const fingerprintOf = (sealer: CredentialCipher): string =>
    sealer.fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], onWorkerDatabase())
    ctx = await seedTestContext(owner, app, prefix)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
    redis.disconnect()
  })
  beforeEach(() => {
    lines.length = 0
  })

  const unchecked = (work: () => Promise<void>): Promise<void> =>
    withoutBoundCheck(owner, COLUMNS[0], () =>
      withoutBoundCheck(owner, COLUMNS[1], () => withoutBoundCheck(owner, COLUMNS[2], work))
    )

  function run(
    args: Partial<SweepArgs>,
    switchOn = true,
    sealer: CredentialCipher = cipher,
    redisKey = `${prefix}:no-memory`
  ): Promise<SweepExit> {
    const prisma = createGuardedWorkerPrisma()
    const audit = app.get(AuditService)
    return runSealedSweep(
      { organizations: [ctx.orgA.id], apply: true, rotate: false, ...args },
      sweepPorts({
        prisma,
        jobContext: new JobContext(prisma),
        audit,
        credentials: new CredentialsResealService(prisma, sealer, audit, logger, switchOn),
        fiscal: new FiscalResealService(prisma, sealer, audit, logger),
        switchOn,
        previousKey: sealer.hasPreviousKey,
        sameDatabase: () =>
          sealedSweepPreflight({
            ownerUrl: connectionUrls().owner,
            identityOfTheSweep: async () =>
              (await prisma.client.$queryRawUnsafe<DatabaseIdentity[]>(DATABASE_IDENTITY_SQL))[0],
            write: () => undefined
          }),
        deployedKey: () => readRememberedKeyState(sealer, REDIS_URL, redisKey),
        // Stands for the count of what is left: this suite reads the rows itself
        verdict: () => Promise.resolve(0),
        write: line => lines.push(line),
        pageSize: 1
      })
    )
  }

  const plain = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes)

  interface Planted {
    webhook: string
    data: string
  }

  // One credential value, one fiscal value of a customer and the credentials of the issuer, all in format 1
  async function plant(
    organizationId: string,
    storeId: string,
    sealer: CredentialCipher = unbound
  ): Promise<Planted> {
    const webhook = (await createWebhook(owner, { storeId })).id
    await owner.webhook.update({
      where: { id: webhook },
      data: { secret: plain(sealer.seal({ secret: SECRET })) }
    })
    const customer = await createCustomer(owner, { storeId })
    const data = randomUUID()
    await owner.customerFiscalData.create({
      data: {
        id: data,
        storeId,
        customerId: customer.id,
        dataEncrypted: plain(sealer.seal({ taxId: SECRET }))
      }
    })
    const issuer = {
      providerId: 'simulator',
      legalName: 'sweep-issuer',
      taxId: 'SWEEP-TAX',
      address: { line1: 'x' },
      environment: 'sandbox',
      credentialsEncrypted: plain(sealer.seal({ signingKey: SECRET }))
    }
    await owner.fiscalIssuer.upsert({
      where: { organizationId },
      create: { organizationId, ...issuer },
      update: issuer
    })
    return { webhook, data }
  }

  async function stored(organizationId: string, planted: Planted): Promise<Buffer[]> {
    const [webhook, data, issuer] = await Promise.all([
      owner.webhook.findUniqueOrThrow({ where: { id: planted.webhook } }),
      owner.customerFiscalData.findUniqueOrThrow({ where: { id: planted.data } }),
      owner.fiscalIssuer.findUniqueOrThrow({ where: { organizationId } })
    ])
    return [webhook.secret, data.dataEncrypted, issuer.credentialsEncrypted].map(value =>
      Buffer.from(value ?? new Uint8Array())
    )
  }

  async function remove(planted: Planted[]): Promise<void> {
    await owner.webhook.deleteMany({ where: { id: { in: planted.map(p => p.webhook) } } })
    await owner.customerFiscalData.deleteMany({ where: { id: { in: planted.map(p => p.data) } } })
    await owner.fiscalIssuer.deleteMany({
      where: { organizationId: { in: [ctx.orgA.id, ctx.orgB.id] } }
    })
  }

  it('reaches the fiscal values of an organization with no books, which the nightly check of the books does not queue', async () => {
    const queued: string[] = []
    const scheduler = new FinanceReconcileScheduler(
      {} as never,
      {
        addBulk: (jobs: { data: { organizationId: string } }[]) => {
          queued.push(...jobs.map(job => job.data.organizationId))
          return Promise.resolve()
        }
      } as never,
      createGuardedWorkerPrisma(),
      logger,
      new JobContext(createGuardedWorkerPrisma())
    )
    await scheduler.enqueueAll(new Date())
    expect(queued).not.toContain(ctx.orgA.id)

    await unchecked(async () => {
      const a = await plant(ctx.orgA.id, ctx.storeA.id)
      const b = await plant(ctx.orgB.id, ctx.storeB.id)
      try {
        const beforeA = await stored(ctx.orgA.id, a)
        const beforeB = await stored(ctx.orgB.id, b)

        // A dry run and a refused run leave every byte
        expect(await run({ apply: false })).toBe(0)
        expect(await run({}, false)).toBe(2)
        expect(await stored(ctx.orgA.id, a)).toEqual(beforeA)

        expect(await run({})).toBe(0)

        const [webhook, data, issuer] = await stored(ctx.orgA.id, a)
        if (webhook === undefined || data === undefined || issuer === undefined)
          throw new Error('three values')
        expect([webhook, data, issuer].every(value => isBoundSealed(value))).toBe(true)
        expect(
          cipher.open(webhook, sealedAad(SealedPurposes.WEBHOOK_SECRET, ctx.storeA.id, a.webhook))
        ).toEqual({ secret: SECRET })
        expect(cipher.open(data, customerFiscalDataAad(ctx.storeA.id, a.data))).toEqual({
          taxId: SECRET
        })
        expect(cipher.open(issuer, fiscalIssuerCredentialsAad(ctx.orgA.id))).toEqual({
          signingKey: SECRET
        })
        // The other organization was not asked for
        expect(await stored(ctx.orgB.id, b)).toEqual(beforeB)
        expect(lines.join('\n')).not.toContain(SECRET)
        expect(
          await waitForAuditEntries(
            owner,
            { organizationId: ctx.orgA.id, action: AuditAction.CREDENTIALS_VALUE_RESEALED },
            1
          )
        ).toHaveLength(1)

        // A second run writes nothing
        const after = await stored(ctx.orgA.id, a)
        expect(await run({})).toBe(0)
        expect(await stored(ctx.orgA.id, a)).toEqual(after)

        // Every organization: the other one is reached too, across pages
        // 1 is allowed: the database is shared and another suite may have left a value nothing opens
        expect(await run({ organizations: 'all' })).not.toBe(2)
        expect((await stored(ctx.orgB.id, b)).every(value => isBoundSealed(value))).toBe(true)
      } finally {
        await remove([a, b])
      }
    })
  })

  it('answers 1 for a value no key opens, leaves it byte for byte and prints no value', async () => {
    await unchecked(async () => {
      const a = await plant(ctx.orgA.id, ctx.storeA.id, new CredentialCipher(randomBytes(32)))
      try {
        const before = await stored(ctx.orgA.id, a)

        expect(await run({})).toBe(1)

        expect(await stored(ctx.orgA.id, a)).toEqual(before)
        expect(lines.join('\n')).toContain('key_mismatch')
        expect(lines.join('\n')).not.toContain(SECRET)
      } finally {
        await remove([a])
      }
    })
  })

  it('with --rotate seals a credential of the previous key with the current one alone; without it a bound value is not opened', async () => {
    const oldKey = randomBytes(32)
    const newKey = randomBytes(32)
    const rotating = new CredentialCipher(newKey, oldKey, { bindStored: true })
    const webhook = (await createWebhook(owner, { storeId: ctx.storeA.id })).id
    const aad = sealedAad(SealedPurposes.WEBHOOK_SECRET, ctx.storeA.id, webhook)
    await owner.webhook.update({
      where: { id: webhook },
      data: { secret: plain(new CredentialCipher(oldKey).seal({ secret: SECRET }, aad)) }
    })
    const read = async (): Promise<Uint8Array> =>
      (await owner.webhook.findUniqueOrThrow({ where: { id: webhook } })).secret

    const before = Buffer.from(await read())
    const redisKey = `${prefix}:credentials-key-check-rotation`
    await redis.set(redisKey, fingerprintOf(rotating))
    expect(await run({}, true, rotating, redisKey)).toBe(0)
    expect(Buffer.from(await read())).toEqual(before)

    expect(await run({ rotate: true }, true, rotating, redisKey)).toBe(0)
    await redis.del(redisKey)
    expect(new CredentialCipher(newKey).open(await read(), aad)).toEqual({ secret: SECRET })
    await owner.webhook.delete({ where: { id: webhook } })
  })

  it('with a mistyped current key and the real one as previous, writes nothing: it would seal the data under a key nobody else has', async () => {
    const deployed = randomBytes(32)
    const webhook = (await createWebhook(owner, { storeId: ctx.storeA.id })).id
    const aad = sealedAad(SealedPurposes.WEBHOOK_SECRET, ctx.storeA.id, webhook)
    await owner.webhook.update({
      where: { id: webhook },
      data: { secret: plain(new CredentialCipher(deployed).seal({ secret: SECRET }, aad)) }
    })
    const read = async (): Promise<Buffer> =>
      Buffer.from((await owner.webhook.findUniqueOrThrow({ where: { id: webhook } })).secret)
    const before = await read()
    const mistyped = new CredentialCipher(randomBytes(32), deployed, { bindStored: true })
    // What the api and the worker remembered at their last start
    const redisKey = `${prefix}:credentials-key-check`
    await redis.set(redisKey, fingerprintOf(new CredentialCipher(deployed)))

    expect(await run({ rotate: true }, true, mistyped, redisKey)).toBe(2)
    expect(await read()).toEqual(before)

    expect(lines.join('\n')).toContain('no api or worker has started')
    // The check only reads
    expect(await redis.get(redisKey)).toBe(fingerprintOf(new CredentialCipher(deployed)))

    await redis.set(redisKey, fingerprintOf(new CredentialCipher(randomBytes(32))))
    expect(await run({ rotate: true }, true, mistyped, redisKey)).toBe(2)
    expect(lines.join('\n')).toContain('neither')

    // Nothing remembered is not a yes either, and nothing is remembered by asking
    await redis.del(redisKey)
    expect(await run({ rotate: true }, true, mistyped, redisKey)).toBe(2)
    expect(await redis.keys(`${redisKey}*`)).toEqual([])
    expect(await read()).toEqual(before)

    // A Redis that does not answer ends at once and is not a yes. The connection has a listener of its errors: with none ioredis prints
    // them, and the message names the address
    const connect = jest.spyOn(Redis.prototype, 'connect')
    const started = Date.now()
    expect(await readRememberedKeyState(mistyped, 'redis://127.0.0.1:1', redisKey)).toBe(
      'unreachable'
    )
    expect(Date.now() - started).toBeLessThan(6000)
    expect((connect.mock.contexts[0] as Redis).listenerCount('error')).toBeGreaterThan(0)
    connect.mockRestore()
    for (const line of lines) expect(line).not.toContain(fingerprintOf(mistyped))
    await owner.webhook.delete({ where: { id: webhook } })
  })

  it('counts what is left of the database it swept, with the count of the format 1: 1 while a value is, and 2 for another database', async () => {
    const owners = connectionUrls().owner
    const worker = createGuardedWorkerPrisma()
    const verdictOf = (ownerUrl: string): Promise<SweepExit> =>
      sealedSweepVerdict({
        ownerUrl,
        identityOfTheSweep: async () =>
          (await worker.client.$queryRawUnsafe<DatabaseIdentity[]>(DATABASE_IDENTITY_SQL))[0],
        write: line => lines.push(line)
      })
    const another = new URL(owners)
    another.pathname = '/postgres'

    await unchecked(async () => {
      const a = await plant(ctx.orgA.id, ctx.storeA.id)
      try {
        expect(await verdictOf(owners)).toBe(1)
        expect(lines).toContain('webhooks.secret=1')
        expect(await verdictOf(another.toString())).toBe(2)
        expect(await run({})).toBe(0)
        expect(await verdictOf(owners)).toBe(0)
      } finally {
        await remove([a])
      }
    })
  })

  it('writes one audit entry for every value, also past the queue of the audit service', async () => {
    const TOTAL = 1100
    const ids = Array.from({ length: TOTAL }, () => randomUUID())
    await withoutBoundCheck(owner, COLUMNS[0], async () => {
      await owner.webhook.createMany({
        data: ids.map(id => ({
          id,
          storeId: ctx.storeA.id,
          url: `https://8.8.8.8/sweep/${id}`,
          events: ['order.created'],
          secret: plain(unbound.seal({ secret: SECRET })),
          createdBy: randomUUID()
        }))
      })

      expect(await run({})).toBe(0)

      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.CREDENTIALS_VALUE_RESEALED, resourceId: { in: ids } }
        })
      ).toBe(TOTAL)
      await owner.webhook.deleteMany({ where: { id: { in: ids } } })
    })
  }, 120_000)
})
