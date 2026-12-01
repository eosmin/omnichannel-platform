import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import {
  connectionUrls,
  DatabaseRoles,
  ensureStore,
  type OwnerClient
} from '@platform/core/database-testing'

import { createWebhook } from '../builders'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

type Privilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'
type Role = typeof DatabaseRoles.APP | typeof DatabaseRoles.WORKER

// What each role of the application may do with SQL of its own on four tables that one code path writes each. The privileges are asked of the catalog and the
// statements run as each role itself, so a REVOKE that goes missing (or a grant a later migration gives back) fails here. `column` is a column the statement
// "SET column = column" can name, so an UPDATE is tried without changing a value.
const TABLES = [
  {
    table: 'fiscal_deliveries',
    column: 'status',
    // The hand delivery of the api is the only writer; the worker lost UPDATE earlier
    held: { app: ['SELECT', 'UPDATE'], worker: ['SELECT'] },
    refused: { app: ['DELETE', 'TRUNCATE'], worker: ['UPDATE', 'DELETE', 'TRUNCATE'] }
  },
  {
    table: 'retention_settings',
    column: 'updated_at',
    held: { app: ['SELECT', 'INSERT', 'UPDATE'], worker: ['SELECT', 'UPDATE'] },
    refused: { app: ['DELETE', 'TRUNCATE'], worker: ['DELETE', 'TRUNCATE'] }
  },
  {
    table: 'return_reception_batches',
    column: 'status',
    held: { app: ['SELECT', 'INSERT', 'UPDATE'], worker: ['SELECT', 'UPDATE'] },
    refused: { app: ['DELETE', 'TRUNCATE'], worker: ['DELETE', 'TRUNCATE'] }
  },
  {
    table: 'webhook_deliveries',
    column: 'attempt',
    // The worker inserts a delivery and the retention sweep deletes the old ones; the application reads them
    held: { app: ['SELECT'], worker: ['SELECT', 'INSERT', 'DELETE'] },
    refused: { app: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'], worker: ['UPDATE', 'TRUNCATE'] }
  }
] as const satisfies readonly {
  table: string
  column: string
  held: Record<'app' | 'worker', readonly Privilege[]>
  refused: Record<'app' | 'worker', readonly Privilege[]>
}[]

const ROLES: readonly { key: 'app' | 'worker'; role: Role }[] = [
  { key: 'app', role: DatabaseRoles.APP },
  { key: 'worker', role: DatabaseRoles.WORKER }
]

const MIGRATION = '20270328150000_revoke_unused_table_privileges'

describe('four tables written by one code path: what an application role can do', () => {
  const prefix = newRunPrefix()
  const urls = connectionUrls()
  const clients: pg.Client[] = []
  let owner: OwnerClient
  let organizationId: string
  let storeId: string

  const connect = async (url: string): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    clients.push(client)
    return client
  }
  const held = async (
    client: pg.Client,
    role: string,
    table: string,
    privilege: string
  ): Promise<boolean> => {
    const { rows } = await client.query<{ held: boolean }>(
      'SELECT has_table_privilege($1, $2, $3) AS held',
      [role, table, privilege]
    )
    return rows[0]?.held === true
  }
  // The context the policies read, as a transaction of the application sets it
  const enter = async (client: pg.Client, stores: string, organizations = ''): Promise<void> => {
    await client.query('BEGIN')
    await client.query(
      "SELECT set_config('app.store_ids', $1, true), set_config('app.organization_ids', $2, true)",
      [stores, organizations]
    )
  }

  beforeAll(async () => {
    owner = ownerClient()
    const org = await owner.organization.create({
      data: { name: `${prefix}-a`, slug: `${prefix}-a` }
    })
    organizationId = org.id
    storeId = (await ensureStore(owner, org.id, `${prefix}-store-a`)).id
  })
  afterAll(async () => {
    await Promise.all(clients.map(client => client.end()))
    await cleanUp(owner, prefix)
    await owner.$disconnect()
  })

  describe.each(TABLES)('$table', ({ table, column, held: allowed, refused }) => {
    it('holds the privileges its writers need and none that they do not', async () => {
      const owned = await connect(urls.owner)
      for (const { key, role } of ROLES) {
        for (const privilege of allowed[key]) {
          expect({ role, privilege, held: await held(owned, role, table, privilege) }).toEqual({
            role,
            privilege,
            held: true
          })
        }
        for (const privilege of refused[key]) {
          expect({ role, privilege, held: await held(owned, role, table, privilege) }).toEqual({
            role,
            privilege,
            held: false
          })
        }
      }
    })

    it.each(ROLES)(
      'refuses the statements of $key that the role may not make (42501), and lets the others run',
      async ({ key }) => {
        const client = await connect(urls[key])
        const statements: Record<Privilege, string | null> = {
          SELECT: `SELECT 1 FROM ${table} WHERE false`,
          // An INSERT needs a row that is valid for the table: the catalog above answers for it
          INSERT: null,
          UPDATE: `UPDATE ${table} SET ${column} = ${column} WHERE false`,
          DELETE: `DELETE FROM ${table} WHERE false`,
          TRUNCATE: `TRUNCATE ${table}`
        }
        for (const privilege of refused[key]) {
          const statement = statements[privilege]
          if (statement === null) continue
          await client.query('BEGIN')
          await expect(client.query(statement)).rejects.toMatchObject({ code: '42501' })
          await client.query('ROLLBACK')
        }
        for (const privilege of allowed[key]) {
          const statement = statements[privilege]
          if (statement === null) continue
          await enter(client, storeId, organizationId)
          await expect(client.query(statement)).resolves.toBeDefined()
          await client.query('ROLLBACK')
        }
      }
    )

    it('leaves the owner able to remove a row (the cleanup of the suites)', async () => {
      const owned = await connect(urls.owner)
      await owned.query('BEGIN')
      try {
        await expect(owned.query(`DELETE FROM ${table} WHERE false`)).resolves.toBeDefined()
      } finally {
        await owned.query('ROLLBACK')
      }
    })
  })

  describe('what the code that writes these tables still does', () => {
    const aDelivery = async (webhookId: string, createdAt: Date): Promise<string> => {
      const row = await owner.webhookDelivery.create({
        data: {
          webhookId,
          event: 'order.created',
          durationMs: 10,
          success: true,
          createdAt
        },
        select: { id: true }
      })
      return row.id
    }

    it('lets the worker sweep the old deliveries of a store, in the shape of the retention run', async () => {
      const webhook = await createWebhook(owner, { storeId })
      const old = await aDelivery(webhook.id, new Date('2020-01-01T00:00:00Z'))
      const fresh = await aDelivery(webhook.id, new Date())
      const worker = await connect(urls.worker)
      await enter(worker, storeId)
      const cutoff = new Date('2021-01-01T00:00:00Z')
      const swept = await worker.query(
        `DELETE FROM webhook_deliveries WHERE id IN (
           SELECT id FROM webhook_deliveries
           WHERE created_at < ($1::timestamptz AT TIME ZONE 'UTC')
             AND (webhook_id IN (SELECT id FROM webhooks WHERE store_id = $2)
               OR plugin_installation_id IN (SELECT id FROM plugin_installations WHERE store_id = $2))
           ORDER BY created_at LIMIT 500)`,
        [cutoff, storeId]
      )
      await worker.query('COMMIT')
      expect(swept.rowCount).toBe(1)
      const left = await owner.webhookDelivery.findMany({
        where: { webhookId: webhook.id },
        select: { id: true }
      })
      expect(left.map(row => row.id)).toEqual([fresh])
      expect(left.map(row => row.id)).not.toContain(old)
    })

    it('lets the worker insert a delivery', async () => {
      const webhook = await createWebhook(owner, { storeId })
      const worker = await connect(urls.worker)
      await enter(worker, storeId)
      const inserted = await worker.query(
        `INSERT INTO webhook_deliveries (id, webhook_id, event, duration_ms, success, attempt)
         VALUES ($1, $2, 'order.created', 5, true, 1)`,
        [randomUUID(), webhook.id]
      )
      await worker.query('COMMIT')
      expect(inserted.rowCount).toBe(1)
    })

    // The foreign keys that cascade run as the owner of the table, so the REVOKE of DELETE does not stop them. Deleting a store as the application (the
    // role that does it) takes its retention windows, its webhooks and the deliveries of those with it.
    it('still removes the retention windows, the webhooks and their deliveries with a store, as the application', async () => {
      const store = (await ensureStore(owner, organizationId, `${prefix}-store-gone`)).id
      const webhook = await createWebhook(owner, { storeId: store })
      await aDelivery(webhook.id, new Date())
      const counts = async (): Promise<number[]> =>
        Promise.all([
          owner.retentionSettings.count({ where: { storeId: store } }),
          owner.webhook.count({ where: { storeId: store } }),
          owner.webhookDelivery.count({ where: { webhookId: webhook.id } })
        ])
      expect(await counts()).toEqual([1, 1, 1])

      const application = await connect(urls.app)
      await enter(application, store, organizationId)
      const removed = await application.query('DELETE FROM stores WHERE id = $1', [store])
      await application.query('COMMIT')
      expect(removed.rowCount).toBe(1)
      expect(await counts()).toEqual([0, 0, 0])
    })

    // The two tables that a store restricts are not removed by it: the delete of a store that holds one is refused by the foreign key (23001 or 23503, as the server's major version names a RESTRICT), and
    // the answer is the same with the REVOKE as before it, so the guard of the service that lists a store's tables stays the one that explains it.
    it('keeps refusing, by the foreign key, to remove a store that holds a reception batch', async () => {
      const store = (await ensureStore(owner, organizationId, `${prefix}-store-held`)).id
      await owner.$executeRaw`INSERT INTO return_reception_batches (id, store_id, created_by)
        VALUES (${randomUUID()}, ${store}, ${randomUUID()})`
      const application = await connect(urls.app)
      await enter(application, store, organizationId)
      // The code of a RESTRICT differs between major versions of Postgres (23001 on some, 23503 on others); the constraint that refuses is the same
      const refused = await application.query('DELETE FROM stores WHERE id = $1', [store]).then(
        () => null,
        (error: unknown) => error as { code?: string; constraint?: string }
      )
      await application.query('ROLLBACK')
      expect(refused?.constraint).toBe('return_reception_batches_store_id_fkey')
      expect(['23001', '23503']).toContain(refused?.code)
    })
  })

  // The rollback gives the grants back and the migration takes them again, both safe to repeat. They run inside a transaction that is rolled back, so the
  // privileges of the database the rest of the suites use never change.
  it('rolls back to the grant of the first migration, and goes forward again, each safe to repeat', async () => {
    const root = join(__dirname, '../../libs/core/database')
    const script = (path: string): string =>
      readFileSync(join(root, path), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')
    const rollback = script(`rollbacks/${MIGRATION}.rollback.sql`)
    const migration = script(`prisma/migrations/${MIGRATION}/migration.sql`)
    const state = async (client: pg.Client): Promise<Record<string, boolean>> => {
      const out: Record<string, boolean> = {}
      for (const { table } of TABLES) {
        for (const { role } of ROLES) {
          for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] as const) {
            out[`${table}.${role}.${privilege}`] = await held(client, role, table, privilege)
          }
        }
      }
      return out
    }
    const owned = await connect(urls.owner)
    const before = await state(owned)
    await owned.query('BEGIN')
    try {
      await owned.query(rollback)
      await owned.query(rollback)
      const rolledBack = await state(owned)
      // The grant of the first migration: DELETE everywhere, UPDATE where a writer needs it (the worker has none on fiscal_deliveries since 20270219100000)
      expect(rolledBack['fiscal_deliveries.platform_app.DELETE']).toBe(true)
      expect(rolledBack['fiscal_deliveries.platform_worker.DELETE']).toBe(true)
      expect(rolledBack['retention_settings.platform_worker.DELETE']).toBe(true)
      expect(rolledBack['return_reception_batches.platform_app.DELETE']).toBe(true)
      expect(rolledBack['webhook_deliveries.platform_app.INSERT']).toBe(true)
      expect(rolledBack['webhook_deliveries.platform_app.UPDATE']).toBe(true)
      expect(rolledBack['webhook_deliveries.platform_app.DELETE']).toBe(true)
      expect(rolledBack['webhook_deliveries.platform_worker.UPDATE']).toBe(true)
      expect(rolledBack['fiscal_deliveries.platform_worker.UPDATE']).toBe(false)
      for (const [key, value] of Object.entries(rolledBack)) {
        if (key.endsWith('.TRUNCATE')) expect({ key, value }).toEqual({ key, value: false })
      }
      await owned.query(migration)
      await owned.query(migration)
      expect(await state(owned)).toEqual(before)
    } finally {
      await owned.query('ROLLBACK')
    }
    expect(await state(owned)).toEqual(before)
  })
})
