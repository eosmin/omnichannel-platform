import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import { PrismaService } from '@platform/core/database'
import {
  connectionUrls,
  DatabaseRoles,
  replicaConnectionUrl
} from '@platform/core/database-testing'

// The columns of time are `timestamp without time zone` and Prisma writes them in UTC, so an instant that SQL compares with `now()` is read as the
// wall clock of the SESSION: with a session in El Salvador (UTC-6) a token that died an hour ago lived five hours more, and with one in Tokyo (UTC+9)
// a live one was dead. Two things hold the line: the two lookups of the public data request flow compare against `now() AT TIME ZONE 'UTC'`
// whatever the session says, and the roles of the application open their sessions in UTC (a setting of the role, 20270328130000), which the api and
// the worker check when they start.

const ZONES = ['UTC', 'America/El_Salvador', 'Asia/Tokyo'] as const

const urls = connectionUrls()

describe('the zone of the session and the public data request lookups', () => {
  const raw = new pg.Client({ connectionString: urls.owner })

  beforeAll(async () => {
    await raw.connect()
  })
  afterAll(async () => {
    await raw.end().catch(() => undefined)
  })

  // A request with a token that dies `tokenIn` from now, and a file kept until `fileIn` from now, both written the way Prisma writes them (UTC).
  // The lookup is called as the api role with no tenant context, inside a transaction that ends in ROLLBACK, with the session in `zone`.
  async function lookup(
    fn: 'resolve_dsr_verification' | 'resolve_dsr_export_download',
    zone: string,
    facts: { tokenIn: string; fileIn?: string }
  ): Promise<number> {
    const run = randomUUID().slice(0, 8)
    const download = fn === 'resolve_dsr_export_download'
    await raw.query('BEGIN')
    try {
      await raw.query(
        `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, 'fixture', $1, now() AT TIME ZONE 'UTC')`,
        [`org-${run}`]
      )
      await raw.query(
        `INSERT INTO stores (id, organization_id, name, slug, updated_at) VALUES ($1, $2, 'fixture', $1, now() AT TIME ZONE 'UTC')`,
        [`store-${run}`, `org-${run}`]
      )
      await raw.query(
        `INSERT INTO data_subject_requests (id, organization_id, store_id, type, status, subject_type, deadline_at, result_key, result_expires_at)
         VALUES ($1, $2, $3, $4, $5, 'customer', (now() AT TIME ZONE 'UTC') + interval '30 days', $6, (now() AT TIME ZONE 'UTC') + ($7)::interval)`,
        [
          `req-${run}`,
          `org-${run}`,
          `store-${run}`,
          download ? 'access' : 'erasure',
          download ? 'completed' : 'pending_verification',
          download ? `exports/${run}.zip` : null,
          facts.fileIn ?? '7 days'
        ]
      )
      await raw.query(
        `INSERT INTO verification_tokens (id, type, token_hash, subject, expires_at)
         VALUES ($1, $2, $3, $4, (now() AT TIME ZONE 'UTC') + ($5)::interval)`,
        [
          `tok-${run}`,
          download ? 'dsr_export_download' : 'dsr_verification',
          `hash-${run}`,
          `req-${run}`,
          facts.tokenIn
        ]
      )
      await raw.query(`SET LOCAL ROLE ${DatabaseRoles.APP}`)
      await raw.query(
        "SELECT set_config('app.store_ids', '', true), set_config('app.organization_ids', '', true)"
      )
      await raw.query(`SET LOCAL TIME ZONE '${zone}'`)
      const { rows } = await raw.query(`SELECT * FROM ${fn}($1)`, [`hash-${run}`])
      return rows.length
    } finally {
      await raw.query('ROLLBACK').catch(() => undefined)
    }
  }

  describe.each(ZONES)('with the session in %s', zone => {
    it('opens the verification of a token that is alive and refuses one that died a minute ago', async () => {
      expect(await lookup('resolve_dsr_verification', zone, { tokenIn: '1 minute' })).toBe(1)
      expect(await lookup('resolve_dsr_verification', zone, { tokenIn: '-1 minute' })).toBe(0)
    })

    it('opens the download of a token and a file that are alive, and refuses a dead token or a file kept until a minute ago', async () => {
      expect(
        await lookup('resolve_dsr_export_download', zone, {
          tokenIn: '1 minute',
          fileIn: '1 minute'
        })
      ).toBe(1)
      expect(await lookup('resolve_dsr_export_download', zone, { tokenIn: '-1 minute' })).toBe(0)
      expect(
        await lookup('resolve_dsr_export_download', zone, {
          tokenIn: '1 minute',
          fileIn: '-1 minute'
        })
      ).toBe(0)
    })
  })

  it.each([DatabaseRoles.APP, DatabaseRoles.WORKER])(
    'opens the sessions of %s in UTC with nothing asked by the connection',
    async role => {
      const url = role === DatabaseRoles.APP ? urls.app : urls.worker
      const client = new pg.Client({ connectionString: url })
      await client.connect()
      try {
        const { rows } = await client.query<{ zone: string }>(
          'SELECT current_setting($1) AS zone',
          ['TimeZone']
        )
        expect(rows[0]?.zone).toBe('UTC')
      } finally {
        await client.end()
      }
    }
  )
})

// What the service does when it starts (api and worker, the primary and the replica): a session that is not in UTC stops the start, and the
// message names the role, the zone it found and the fix, so a person at the deploy knows what to do. The zone is asked of the connection with the
// startup option `-c TimeZone=...`, which wins over the setting of the role, the way a URL or an environment of a deploy would.
describe('the start check of the zone of the session', () => {
  const withZone = (url: string, zone: string): string => {
    const parsed = new URL(url)
    parsed.searchParams.set('options', `-c TimeZone=${zone}`)
    return parsed.toString()
  }

  it('lets the service start when the sessions are in UTC, and names the role, the zone and the fix when they are not', async () => {
    const ok = new PrismaService({
      databaseUrl: urls.app,
      verifySessionTimeZone: true,
      poolSize: 1
    })
    await expect(ok.onModuleInit()).resolves.toBeUndefined()
    await ok.onModuleDestroy()

    const bad = new PrismaService({
      databaseUrl: withZone(urls.app, 'America/El_Salvador'),
      verifySessionTimeZone: true,
      poolSize: 1
    })
    const failure = await bad.onModuleInit().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    expect(failure).not.toBeNull()
    expect(failure).toContain(DatabaseRoles.APP)
    expect(failure).toContain('America/El_Salvador')
    expect(failure).toMatch(/ALTER ROLE .* SET timezone = 'UTC'/)
    await bad.onModuleDestroy()
  })

  it('accepts a zone that is not called UTC but reads timestamps as UTC does (GMT), and refuses one that does so only in winter (Europe/London)', async () => {
    const gmt = new PrismaService({
      databaseUrl: withZone(urls.app, 'GMT'),
      verifySessionTimeZone: true,
      poolSize: 1
    })
    await expect(gmt.onModuleInit()).resolves.toBeUndefined()
    await gmt.onModuleDestroy()
    const london = new PrismaService({
      databaseUrl: withZone(urls.app, 'Europe/London'),
      verifySessionTimeZone: true,
      poolSize: 1
    })
    await expect(london.onModuleInit()).rejects.toThrow(/Europe\/London/)
    await london.onModuleDestroy()
  })

  it('opens the sessions of the replica role in UTC too, so a replica URL with no option starts', async () => {
    const service = new PrismaService({
      databaseUrl: urls.app,
      replicaUrl: replicaConnectionUrl(),
      verifySessionTimeZone: true,
      poolSize: 1
    })
    await expect(service.onModuleInit()).resolves.toBeUndefined()
    await service.onModuleDestroy()
  })

  it('does not look at the zone when the service is not asked to (the suites that run a session of their own)', async () => {
    const service = new PrismaService({
      databaseUrl: withZone(urls.app, 'America/El_Salvador'),
      poolSize: 1
    })
    await expect(service.onModuleInit()).resolves.toBeUndefined()
    await service.onModuleDestroy()
  })

  it('checks the replica too: a replica session that is not in UTC stops the start', async () => {
    const service = new PrismaService({
      databaseUrl: urls.app,
      replicaUrl: withZone(urls.app, 'Asia/Tokyo'),
      verifySessionTimeZone: true,
      poolSize: 1
    })
    const failure = await service.onModuleInit().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    expect(failure).toContain('Asia/Tokyo')
    expect(failure).toContain('replica')
    await service.onModuleDestroy()
  })
})

// The rollback of 20270328130000: it puts the old bodies back and removes the setting of the roles, refuses when a body is neither of the two it
// knows, and is safe to run twice. Everything runs in a transaction that is thrown away, so the roles and the functions of the shared database
// never change.
describe('the rollback and the migration of the zone of the session', () => {
  const root = join(__dirname, '../../libs/core/database')
  const script = (path: string): string =>
    readFileSync(join(root, path), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')
  const rollback = script('rollbacks/20270328130000_session_utc_dsr_lookups.rollback.sql')
  const migration = script('prisma/migrations/20270328130000_session_utc_dsr_lookups/migration.sql')
  const raw = new pg.Client({ connectionString: urls.owner })

  beforeAll(async () => {
    await raw.connect()
  })
  afterAll(async () => {
    await raw.end().catch(() => undefined)
  })

  const roleZone = async (role: string): Promise<string | null> => {
    const { rows } = await raw.query<{ setting: string | null }>(
      `SELECT (SELECT split_part(s, '=', 2) FROM pg_db_role_setting d, unnest(d.setconfig) s
                WHERE d.setrole = r.oid AND d.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
                  AND lower(s) LIKE 'timezone=%' LIMIT 1) AS setting
       FROM pg_roles r WHERE r.rolname = $1`,
      [role]
    )
    return rows[0]?.setting ?? null
  }
  const body = async (name: string): Promise<string> =>
    (
      await raw.query<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = $1`, [
        name
      ])
    ).rows[0]?.src ?? ''
  const inTransaction = async (work: () => Promise<void>): Promise<void> => {
    await raw.query('BEGIN')
    try {
      await work()
    } finally {
      await raw.query('ROLLBACK')
    }
  }

  it('puts the old bodies and the zone of the server back, and does it twice without harm; the migration goes forward again', async () => {
    await inTransaction(async () => {
      expect(await roleZone(DatabaseRoles.APP)).toBe('UTC')
      expect(await body('resolve_dsr_verification')).toContain("AT TIME ZONE 'UTC'")
      await raw.query(rollback)
      await raw.query(rollback)
      expect(await body('resolve_dsr_verification')).not.toContain('AT TIME ZONE')
      expect(await body('resolve_dsr_export_download')).not.toContain('AT TIME ZONE')
      expect(await roleZone(DatabaseRoles.APP)).toBeNull()
      expect(await roleZone(DatabaseRoles.WORKER)).toBeNull()
      expect(await roleZone('platform_replica_ro')).toBeNull()
      await raw.query(migration)
      await raw.query(migration)
      expect(await body('resolve_dsr_export_download')).toContain("AT TIME ZONE 'UTC'")
      expect(await roleZone(DatabaseRoles.WORKER)).toBe('UTC')
      expect(await roleZone('platform_replica_ro')).toBe('UTC')
    })
  })

  it.each(['resolve_dsr_verification', 'resolve_dsr_export_download'])(
    'refuses to roll back when %s was changed after the migration, naming it, and changes nothing',
    async name => {
      await inTransaction(async () => {
        await raw.query(
          `CREATE OR REPLACE FUNCTION ${name}(p_token_hash text) RETURNS TABLE (id text, store_id text, organization_id text)
             LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
             AS $$ SELECT r.id, r.store_id, r.organization_id FROM data_subject_requests r WHERE false $$`
        )
        await raw.query('SAVEPOINT refusal')
        await expect(raw.query(rollback)).rejects.toThrow(
          new RegExp(`the function ${name} was changed`)
        )
        await raw.query('ROLLBACK TO SAVEPOINT refusal')
        expect(await roleZone(DatabaseRoles.APP)).toBe('UTC')
        expect(await body(name)).toContain('WHERE false')
      })
    }
  )
})
