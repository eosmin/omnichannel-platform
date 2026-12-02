import { randomUUID } from 'node:crypto'

import pg from 'pg'

import { isPoolerSaturatedError } from '@platform/core/errors'

import {
  connectionUrls,
  poolerAdminUrl,
  poolerIsRequired,
  poolerUrl
} from '../testing/connection-urls'

import { PrismaService } from './prisma.service'

const pooler = poolerUrl()
if (pooler === undefined && poolerIsRequired()) {
  throw new Error('REQUIRE_POOLER_URLS is set and TEST_POOLER_URL is not')
}
const describeThroughPooler = pooler === undefined ? describe.skip : describe

const runId = randomUUID().slice(0, 8)
// A role of this suite only: PgBouncer keeps one pool for each database and user, so filling it leaves the other suites alone
const ROLE = `pooler_wait_${runId}`
const PASSWORD = `pw_${runId}`
// Over what the stack declares (15 s), and far under the default of PgBouncer (120 s), which is what a pooler with no setting waits
const LONGEST_WAIT_MS = 30_000
const CONNECT_TIMEOUT_MS = 5_000
// What the timers of the pooler may fire early by
const CLOCK_MARGIN_MS = 1_000

async function asAdmin(url: string, sql: string): Promise<Array<Record<string, string>>> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query<Record<string, string>>(sql)).rows
  } finally {
    await client.end()
  }
}

// The error as PgBouncer itself raises it, through the driver and Prisma: the predicate the api answers 503 DATABASE_BUSY with
describeThroughPooler('a pooler with no server connection to give', () => {
  jest.setTimeout(90_000)
  const owner = connectionUrls().owner
  const database = new URL(owner).pathname.slice(1)
  const holders: pg.Client[] = []

  beforeAll(async () => {
    await asAdmin(owner, `CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}'`)
    await asAdmin(owner, `GRANT CONNECT ON DATABASE ${database} TO ${ROLE}`)
  })
  afterAll(async () => {
    for (const holder of holders) await holder.end().catch(() => undefined)
    // The pooler keeps its server connections of the role: they are ended before the role can be dropped
    try {
      await asAdmin(
        owner,
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${ROLE}'`
      )
      await asAdmin(owner, `REVOKE CONNECT ON DATABASE ${database} FROM ${ROLE}`)
    } finally {
      await asAdmin(owner, `DROP ROLE IF EXISTS ${ROLE}`)
    }
  })

  it('gives up on a query that waits, in seconds, with an error the api knows as busy', async () => {
    const config = new Map(
      (await asAdmin(poolerAdminUrl(), 'SHOW CONFIG')).map((row): [string, number] => [
        String(row['key']),
        Number(row['value'])
      ])
    )
    const serverConnections =
      (config.get('default_pool_size') ?? 0) + (config.get('reserve_pool_size') ?? 0)
    expect(serverConnections).toBeGreaterThan(0)
    // Said here, and not as a test that runs out of time: a pooler with no setting waits 120 s
    const queryWaitMs = (config.get('query_wait_timeout') ?? 0) * 1_000
    expect(queryWaitMs).toBeGreaterThan(0)
    expect(queryWaitMs).toBeLessThan(LONGEST_WAIT_MS)
    const url = new URL(connectionUrls().app)
    url.username = ROLE
    url.password = PASSWORD
    // Every server connection of the pool, each held by an open transaction. All at once: the ones over default_pool_size are
    // given after reserve_pool_timeout
    await Promise.all(
      Array.from({ length: serverConnections }, async () => {
        const holder = new pg.Client({ connectionString: url.toString() })
        holder.on('error', () => undefined)
        holders.push(holder)
        await holder.connect()
        await holder.query('BEGIN')
        await holder.query('SELECT 1')
      })
    )

    const service = new PrismaService({
      databaseUrl: url.toString(),
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS
    })
    const startedAt = Date.now()
    let error: unknown
    try {
      error = await service.client.$queryRawUnsafe('SELECT 1').then(
        () => new Error('the query answered while the pool was full'),
        (failure: unknown) => failure
      )
    } finally {
      await service.onModuleDestroy()
    }
    const waited = Date.now() - startedAt

    expect(isPoolerSaturatedError(error)).toBe(true)
    // It waited and was given up, and was not refused at once by a limit of clients
    expect(waited).toBeGreaterThanOrEqual(queryWaitMs - CLOCK_MARGIN_MS)
    expect(waited).toBeLessThan(LONGEST_WAIT_MS)
  })
})
