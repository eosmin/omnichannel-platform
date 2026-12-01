import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import {
  connectionUrls,
  DatabaseRoles,
  ensureStore,
  type OwnerClient
} from '@platform/core/database-testing'
import { DsrStatus } from '@platform/core/domain'

import { createDataSubjectRequest } from '../builders'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

const TABLE = 'data_subject_requests'

// What a role of the application can do with SQL of its own on the data subject requests: read, add and change them (the flow updates a request from
// its intake to its end) but never remove or empty one. A closed request is the evidence of what was kept and why (the rollback of 20270228100000 says
// so), and no code of the application deletes one. The privileges are asked of the catalog and the statements run as each role itself, so a REVOKE
// that goes missing fails here.
describe('the data subject requests: what an application role can do', () => {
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

  const aRequest = (status: string = DsrStatus.COMPLETED) =>
    createDataSubjectRequest(owner, { storeId, status })

  it('holds no privilege to remove or empty one, and keeps the ones to read, add and change', async () => {
    const owned = await connect(urls.owner)
    for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
      for (const [privilege, expected] of [
        ['SELECT', true],
        ['INSERT', true],
        ['UPDATE', true],
        ['DELETE', false],
        ['TRUNCATE', false]
      ] as const) {
        const { rows } = await owned.query<{ held: boolean }>(
          'SELECT has_table_privilege($1, $2, $3) AS held',
          [role, TABLE, privilege]
        )
        expect({ role, privilege, held: rows[0]?.held }).toEqual({
          role,
          privilege,
          held: expected
        })
      }
    }
  })

  it.each([
    ['the application', 'app'],
    ['the worker', 'worker']
  ] as const)(
    'refuses a statement of %s that removes or empties a request, and the row stays',
    async (_label, key) => {
      const request = await aRequest()
      const client = await connect(urls[key])
      for (const statement of [
        `DELETE FROM ${TABLE} WHERE id = '${request.id}'`,
        `DELETE FROM ${TABLE}`,
        `TRUNCATE ${TABLE}`
      ]) {
        await client.query('BEGIN')
        await expect(client.query(statement)).rejects.toMatchObject({ code: '42501' })
        await client.query('ROLLBACK')
      }
      const kept = await owner.dataSubjectRequest.findUniqueOrThrow({
        where: { id: request.id },
        select: { status: true }
      })
      expect(kept.status).toBe(DsrStatus.COMPLETED)
    }
  )

  it('still lets the worker and the application change a request: the flow updates it', async () => {
    const request = await aRequest(DsrStatus.MANUAL_REVIEW)
    const worker = await connect(urls.worker)
    await worker.query(`UPDATE ${TABLE} SET notes = 'worker-update' WHERE id = $1`, [request.id])

    const application = await connect(urls.app)
    await application.query('BEGIN')
    await application.query("SELECT set_config('app.organization_ids', $1, true)", [organizationId])
    const updated = await application.query(
      `UPDATE ${TABLE} SET notes = 'app-update' WHERE id = $1`,
      [request.id]
    )
    await application.query('COMMIT')
    expect(updated.rowCount).toBe(1)

    const row = await owner.dataSubjectRequest.findUniqueOrThrow({
      where: { id: request.id },
      select: { notes: true }
    })
    expect(row.notes).toBe('app-update')
  })

  it('leaves the owner able to remove a request (the cleanup of the suites and a decision made on purpose)', async () => {
    const request = await aRequest()
    const owned = await connect(urls.owner)
    const result = await owned.query(`DELETE FROM ${TABLE} WHERE id = $1`, [request.id])
    expect(result.rowCount).toBe(1)
  })

  // The rollback gives DELETE back and the migration takes it again, both safe to repeat. They run inside a transaction that is rolled back, so the
  // privileges of the database the rest of the suites use never change.
  it('rolls back to the grant of the first migration, and goes forward again, each safe to repeat', async () => {
    const root = join(__dirname, '../../libs/core/database')
    const script = (path: string): string =>
      readFileSync(join(root, path), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')
    const rollback = script('rollbacks/20270328110000_dsr_no_delete.rollback.sql')
    const migration = script('prisma/migrations/20270328110000_dsr_no_delete/migration.sql')
    const held = async (client: pg.Client, privilege: string): Promise<boolean[]> => {
      const out: boolean[] = []
      for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
        const { rows } = await client.query<{ held: boolean }>(
          'SELECT has_table_privilege($1, $2, $3) AS held',
          [role, TABLE, privilege]
        )
        out.push(rows[0]?.held === true)
      }
      return out
    }
    const owned = await connect(urls.owner)
    await owned.query('BEGIN')
    try {
      await owned.query(rollback)
      await owned.query(rollback)
      expect(await held(owned, 'DELETE')).toEqual([true, true])
      expect(await held(owned, 'TRUNCATE')).toEqual([false, false])
      await owned.query(migration)
      await owned.query(migration)
      expect(await held(owned, 'DELETE')).toEqual([false, false])
    } finally {
      await owned.query('ROLLBACK')
    }
    expect(await held(owned, 'DELETE')).toEqual([false, false])
  })
})
