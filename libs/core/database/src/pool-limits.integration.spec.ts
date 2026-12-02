import { randomUUID } from 'node:crypto'

import pg from 'pg'

import {
  isDatabaseUnreachableError,
  isPoolConnectTimeoutError,
  isTransactionWaitError
} from '@platform/core/errors'

import { connectionUrls } from '../testing/connection-urls'

import { PrismaService } from './prisma.service'

const urls = connectionUrls()
const runId = randomUUID().slice(0, 8)
// A role of this suite only: it can log in to the test database and nothing else, with room for ONE connection at a time
const LIMITED_ROLE = `pool_limit_${runId}`
const LIMITED_PASSWORD = `pw_${runId}`
const HOLD_SECONDS = 3
const WAIT_MS = 600
const DATABASE_NAME = new URL(urls.owner).pathname.slice(1)

async function asOwner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: urls.owner })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

// Straight to Postgres, never through PgBouncer (TEST_POOLER_URL): the limit of connections of a role and a port with nothing behind it
// are things of the server, and a pooler keeps its own server connections and answers the client in its own way, so the pooler job of the
// CI would be testing PgBouncer and not the errors the api maps to a 503
function directUrl(): URL {
  return new URL(urls.owner)
}

function urlOf(user: string, password: string): string {
  const url = directUrl()
  url.username = user
  url.password = password
  return url.toString()
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
  } catch (error) {
    return error
  }
  throw new Error('the query was expected to fail and it answered')
}

// What the pool of the database does when it cannot give a connection: the errors the api maps to a 503 (global-exception.filter.ts) as the
// real driver and Prisma raise them, not as a test writes them by hand
describe('a pool that cannot give a connection', () => {
  beforeAll(async () => {
    await asOwner(async owner => {
      await owner.query(
        `CREATE ROLE ${LIMITED_ROLE} LOGIN PASSWORD '${LIMITED_PASSWORD}' CONNECTION LIMIT 1`
      )
      await owner.query(`GRANT CONNECT ON DATABASE ${DATABASE_NAME} TO ${LIMITED_ROLE}`)
    })
  })
  afterAll(async () => {
    await asOwner(async owner => {
      // The grant of CONNECT is an object that depends on the role: taken back first, or the role cannot be dropped
      await owner.query(`REVOKE CONNECT ON DATABASE ${DATABASE_NAME} FROM ${LIMITED_ROLE}`)
      await owner.query(`DROP ROLE IF EXISTS ${LIMITED_ROLE}`)
    })
  })

  async function serviceWith(options: { poolSize: number; connectionTimeoutMillis?: number }) {
    const service = new PrismaService({ databaseUrl: urls.app, ...options })
    await service.onModuleInit()
    return service
  }

  it('gives up with the error of the pool, as pg and Prisma raise it, after connectionTimeoutMillis', async () => {
    const service = await serviceWith({ poolSize: 1, connectionTimeoutMillis: WAIT_MS })
    try {
      const hog = Promise.resolve(
        service.client.$queryRawUnsafe(`SELECT pg_sleep(${HOLD_SECONDS})`)
      ).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 300))
      const started = Date.now()

      const error = await failureOf(Promise.resolve(service.client.$queryRaw`SELECT 1`))

      expect(isPoolConnectTimeoutError(error)).toBe(true)
      expect(Date.now() - started).toBeLessThan(HOLD_SECONDS * 1000)
      // Not what a transaction that waited too long for a connection raises: that one has its own check
      expect(isTransactionWaitError(error)).toBe(false)
      await hog
    } finally {
      await service.onModuleDestroy()
    }
  })

  it('answers the same busy pool with no limit when no timeout is given (the worker): the query waits and then runs', async () => {
    const service = await serviceWith({ poolSize: 1 })
    try {
      const hog = Promise.resolve(service.client.$queryRawUnsafe('SELECT pg_sleep(1.5)')).catch(
        () => undefined
      )
      await new Promise(resolve => setTimeout(resolve, 300))
      const started = Date.now()

      const rows = await service.client.$queryRaw<{ one: number }[]>`SELECT 1 AS one`

      expect(rows[0]?.one).toBe(1)
      // It waited for the connection of the sleep instead of giving up at WAIT_MS
      expect(Date.now() - started).toBeGreaterThan(WAIT_MS + 400)
      await hog
    } finally {
      await service.onModuleDestroy()
    }
  })

  it('raises too_many_connections (53300) when the role has no connection left, and it is known as the database not taking the connection', async () => {
    const limited = new PrismaService({
      databaseUrl: urlOf(LIMITED_ROLE, LIMITED_PASSWORD),
      poolSize: 2,
      verifyReplicaRole: false
    })
    try {
      const hog = Promise.resolve(
        limited.client.$queryRawUnsafe(`SELECT pg_sleep(${HOLD_SECONDS})`)
      ).catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, 300))

      const error = await failureOf(Promise.resolve(limited.client.$queryRaw`SELECT 1`))

      expect(isDatabaseUnreachableError(error)).toBe(true)
      // A pool with room that the server refuses is not a pool that timed out
      expect(isPoolConnectTimeoutError(error)).toBe(false)
      await hog
    } finally {
      await limited.onModuleDestroy()
    }
  })

  it('raises the not-reachable kind of the adapter when nothing listens at the address, and it is known as the database not taking the connection', async () => {
    const url = directUrl()
    url.hostname = '127.0.0.1'
    url.port = '1'
    const closed = new PrismaService({ databaseUrl: url.toString(), poolSize: 1 })
    try {
      const error = await failureOf(Promise.resolve(closed.client.$queryRaw`SELECT 1`))

      expect(isDatabaseUnreachableError(error)).toBe(true)
      expect(isPoolConnectTimeoutError(error)).toBe(false)
    } finally {
      await closed.onModuleDestroy()
    }
  })

  it('does not take a plain failed query for either one', async () => {
    const service = await serviceWith({ poolSize: 1, connectionTimeoutMillis: WAIT_MS })
    try {
      const error = await failureOf(Promise.resolve(service.client.$queryRawUnsafe('SELECT 1/0')))

      expect(isDatabaseUnreachableError(error)).toBe(false)
      expect(isPoolConnectTimeoutError(error)).toBe(false)
    } finally {
      await service.onModuleDestroy()
    }
  })
})
