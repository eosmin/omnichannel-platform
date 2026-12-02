import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { env } from 'node:process'

import pg from 'pg'

import { runFormat1Count } from '@platform/core/database/sealed-format1-count'
import { connectionUrls, DatabaseRoles } from '@platform/core/database-testing'

import { plantSealedRow, withoutTransactionControl } from '../helpers/plant-sealed-row'

const MIGRATION_NAME = '20270328100000_sealed_refuse_format_1'
// The id that `plantSealedRow` gives the row it writes when it is not told another
const PLANTED_WEBHOOK_ID = 'x'
const ISOLATION_WEBHOOK_ID = 'iso'
const ROOT = join(__dirname, '../..')
const ROLLBACK = join(ROOT, `libs/core/database/rollbacks/${MIGRATION_NAME}.rollback.sql`)
const MIGRATION = join(ROOT, `libs/core/database/prisma/migrations/${MIGRATION_NAME}/migration.sql`)

// The deploy of the migration that refuses format 1 as an operator lives it: a database of its own (this suite commits and drops CHECKs, so it
// never touches the one the other suites share), `prisma migrate deploy` as the one that applies the migration, and the count as the only
// supported way to see which column holds the value that stops it. Slow on purpose: it migrates a database from zero.
describe('The deploy of the migration that makes the bound columns refuse format 1', () => {
  jest.setTimeout(600_000)
  const scratch = `${decodeURIComponent(new URL(connectionUrls().owner).pathname.slice(1))}_fmt1_${process.pid}`
  const owner = ((): string => {
    const url = new URL(connectionUrls().owner)
    url.pathname = `/${scratch}`
    return url.toString()
  })()
  let admin: pg.Client
  let client: pg.Client
  let constraintsBefore: string[] = []

  const prisma = (...args: string[]): { status: number | null; output: string } => {
    const done = spawnSync('pnpm', ['exec', 'prisma', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...env, DIRECT_DATABASE_URL: owner }
    })
    return { status: done.status, output: `${done.stdout}${done.stderr}` }
  }
  const count = (url = owner): { status: number | null; output: string } => {
    const done = spawnSync('pnpm', ['exec', 'tsx', 'scripts/count-sealed-format1.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...env, DIRECT_DATABASE_URL: url }
    })
    return { status: done.status, output: `${done.stdout}${done.stderr}` }
  }
  const constraintNames = async (): Promise<string[]> =>
    (
      await client.query<{ conname: string }>(
        `SELECT conrelid::regclass::text || '.' || conname AS conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1`
      )
    ).rows.map(row => row.conname)

  beforeAll(async () => {
    const maintenance = new URL(owner)
    maintenance.pathname = '/postgres'
    admin = new pg.Client({ connectionString: maintenance.toString() })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${scratch}"`)
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: ROOT,
      stdio: 'pipe',
      env: { ...env, DIRECT_DATABASE_URL: owner }
    })
    client = new pg.Client({ connectionString: owner })
    await client.connect()
    constraintsBefore = await constraintNames()
  })
  afterAll(async () => {
    await client?.end()
    await admin?.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`)
    await admin?.end()
  })

  it('shows the operator which column stops the migration, and lets the deploy be repeated after the fix', async () => {
    // The state of the database before the migration: its rollback, its row of Prisma gone, one webhook secret still in format 1 (the sweep did not run)
    await client.query(withoutTransactionControl(ROLLBACK))
    await client.query(
      `DELETE FROM _prisma_migrations WHERE id = (SELECT id FROM _prisma_migrations WHERE migration_name = $1)`,
      [MIGRATION_NAME]
    )
    await client.query('BEGIN')
    await plantSealedRow(client, 'webhooks', 'secret')
    await client.query('COMMIT')

    // The way to see it: the count, before the deploy
    const before = count()
    expect(before.status).toBe(1)
    // It says which database it counted (host and name, no credentials)
    expect(before.output).toContain(`/${scratch}`)
    expect(before.output).toContain('webhooks.secret=1')
    expect(before.output).toContain('carrier_connections.credentials=0')
    expect(before.output).not.toMatch(/aabbcc/i)

    // The migration, run the way Prisma runs it (its own connection, no transaction around it): it refuses
    const own = new pg.Client({ connectionString: owner })
    await own.connect()
    try {
      const refused = await own.query(readFileSync(MIGRATION, 'utf8')).then(
        () => undefined,
        (error: unknown) => error as { code?: string; message: string }
      )
      expect(refused?.code).toBe('23514')
      // And leaves the transaction of its own BEGIN aborted: what Prisma writes next (the log of the failure) is refused too
      await expect(own.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' })
    } finally {
      await own.end()
    }

    // `prisma migrate deploy` itself: it fails, and the repeat is stopped by the failed row until it is resolved
    const first = prisma('migrate', 'deploy')
    expect(first.status).not.toBe(0)
    // The reason of the refusal is not in what Prisma prints (it is only in the log of Postgres): the count above is the way to see it
    expect(first.output).not.toContain('webhooks.secret')
    const second = prisma('migrate', 'deploy')
    expect(second.status).not.toBe(0)
    expect(second.output).toContain('P3009')

    // The fix (what the sweep does), the repeat the runbook gives, and the CHECKs back
    await client.query(`DELETE FROM webhooks WHERE id = $1`, [PLANTED_WEBHOOK_ID])
    expect(count().status).toBe(0)
    const resolved = prisma('migrate', 'resolve', '--rolled-back', MIGRATION_NAME)
    expect(resolved.status).toBe(0)
    const third = prisma('migrate', 'deploy')
    expect(third.status).toBe(0)
    const checks = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'chk\\_%\\_bound' AND convalidated`
    )
    expect(checks.rows[0]?.n).toBeGreaterThanOrEqual(15)
    // The database is whole again: every constraint it had before the rollback and the plant is back (the plant took the CHECKs of its table off)
    expect(await constraintNames()).toEqual(constraintsBefore)
  })

  it('exits 2, and never says zero, over the URL of a role that row level security binds', async () => {
    const tables = (
      await client.query<{ table_name: string }>('SELECT table_name FROM rls_status')
    ).rows.map(row => row.table_name)
    await client.query('SELECT rls_set_enforcement(true, $1::text[])', [tables])
    try {
      const url = new URL(owner)
      url.username = DatabaseRoles.APP
      url.password = env['DB_APP_PASSWORD'] ?? ''
      const bound = count(url.toString())
      expect(bound.output).toContain('could not count')
      expect(bound.output).toContain('does not see every row')
      expect(bound.output).not.toContain('=0')
      expect(bound.output).not.toContain('the migration can run')
      if (url.password !== '') expect(bound.output).not.toContain(url.password)
      expect(bound.status).toBe(2)
      // The owner still counts with row security forced
      expect(count().status).toBe(0)
    } finally {
      await client.query('SELECT rls_set_enforcement(false, $1::text[])', [tables])
    }
  })

  // A policy committed while the count runs applies to its SELECTs at once. The check after them must see it too, which a transaction that keeps
  // the snapshot of its first statement does not: the count sets READ COMMITTED itself, whatever the default of the session, the role or the database
  it.each(['read committed', 'repeatable read', 'serializable'])(
    'refuses when a policy that hides rows is committed during the count (session default: %s)',
    async isolation => {
      const url = new URL(owner)
      url.username = DatabaseRoles.APP
      url.password = env['DB_APP_PASSWORD'] ?? ''
      const reader = new pg.Client({ connectionString: url.toString() })
      await reader.connect()
      try {
        await client.query('BEGIN')
        await plantSealedRow(client, 'webhooks', 'secret', undefined, {
          id: `'${ISOLATION_WEBHOOK_ID}'`
        })
        await client.query('ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY')
        await client.query(
          `CREATE POLICY probe_all ON webhooks FOR SELECT TO ${DatabaseRoles.APP} USING (true)`
        )
        await client.query('COMMIT')
        await reader.query(`SET default_transaction_isolation = '${isolation}'`)

        let hidden = false
        const db = {
          query: async (sql: string) => {
            if (!hidden && sql.startsWith('SELECT count(*)')) {
              hidden = true
              await client.query(
                'CREATE POLICY probe_none ON webhooks AS RESTRICTIVE FOR SELECT TO PUBLIC USING (false)'
              )
            }
            return reader.query(sql)
          }
        }
        const lines: string[] = []
        await expect(runFormat1Count(db, line => lines.push(line))).rejects.toThrow(
          /does not see every row of webhooks \(/
        )
        expect(hidden).toBe(true)
        expect(lines).toEqual([])
      } finally {
        await reader.end()
        await client.query('DROP POLICY IF EXISTS probe_none ON webhooks')
        await client.query('DROP POLICY IF EXISTS probe_all ON webhooks')
        await client.query('ALTER TABLE webhooks DISABLE ROW LEVEL SECURITY')
        await client.query(`DELETE FROM webhooks WHERE id = $1`, [ISOLATION_WEBHOOK_ID])
      }
    }
  )

  it('says it could not read, and exits 2, when it cannot reach the database', () => {
    const lost = count('postgresql://127.0.0.1:1/none')
    expect(lost.status).toBe(2)
    expect(lost.output).toContain('could not count')
  })
})
