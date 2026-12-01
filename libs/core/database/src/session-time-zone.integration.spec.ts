import pg from 'pg'

import {
  connectionUrls,
  DatabaseRoles,
  poolerIsRequired,
  poolerUrl
} from '../testing/connection-urls'

import { PrismaService } from './prisma.service'

const urls = connectionUrls()

// The roles of the application open their sessions in UTC (migration 20270328130000, a setting of the role) and the api and the worker check it
// when they start. These cases use the URLs of the roles, which go through PgBouncer in transaction mode when TEST_POOLER_URL is set (the
// `pooler-tests` job of the CI): a role setting must still be in force on a backend that the pooler hands over, and the check of the start must pass
// through it.
describe('the zone of the sessions of the roles of the application', () => {
  // The job of the CI that runs this through PgBouncer says so (REQUIRE_POOLER_URLS): there the URLs MUST go through the pooler, so a job that lost
  // TEST_POOLER_URL fails here instead of proving the zone on a direct connection and calling it done. Anywhere else the URLs are the direct ones.
  it('goes through the pooler in the job that is about the pooler', () => {
    if (!poolerIsRequired()) return
    const pooler = poolerUrl()
    expect(pooler).toBeDefined()
    for (const url of [urls.app, urls.worker]) {
      expect(new URL(url).port).toBe(pooler?.port)
    }
  })

  it.each([
    [DatabaseRoles.APP, urls.app],
    [DatabaseRoles.WORKER, urls.worker]
  ])('is UTC for %s with nothing asked by the connection', async (_role, url) => {
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      const { rows } = await client.query<{ zone: string }>('SELECT current_setting($1) AS zone', [
        'TimeZone'
      ])
      expect(rows[0]?.zone).toBe('UTC')
    } finally {
      await client.end()
    }
  })

  it.each([
    ['the api', urls.app],
    ['the worker', urls.worker]
  ])('lets %s start with the check of the zone on', async (_who, url) => {
    const service = new PrismaService({
      databaseUrl: url,
      verifySessionTimeZone: true,
      poolSize: 2
    })
    await expect(service.onModuleInit()).resolves.toBeUndefined()
    await service.onModuleDestroy()
  })
})
