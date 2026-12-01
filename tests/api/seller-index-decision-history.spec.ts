import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import {
  connectionUrls,
  DatabaseRoles,
  type OwnerClient,
  rlsEnforcementRequested
} from '@platform/core/database-testing'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

const INSUFFICIENT_PRIVILEGE = '42501'
const IMMUTABLE = /SELLER_INDEX_DECISION_IMMUTABLE/u
const KEY_ONE = 's00000001'
const KEY_TWO = 's00000002'

interface HistoryRow {
  key_id: string
  reason: string
  decided_by: string
  decided_at: Date
  organization_id: string
}

// The history of the decisions about the unreadable sellers: every decision the function takes is also a row of an append-only table, so a decision
// taken again under another key (after a rotation) no longer overwrites who decided, when and why. Written only by the function.
describe('The history of the decisions about the unreadable sellers', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  // A purchase of the organization with its one concept and a mark of the sweep, written as the owner. No hash: it is pending under any key
  async function flagged(organizationId: string): Promise<string> {
    const id = randomUUID()
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
        VALUES (${id}, ${organizationId}, ${`history-${id}`}, '2026-11-01'::date, '13', decode('02' || repeat('00', 40), 'hex'), NULL, 1000, 0, 100, '1', '2', '2', '1', 'history-suite')
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'service', 'service', 1000 FROM header`
    await owner.$executeRaw`
      INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
      VALUES (${organizationId}, ${id}, 'key_mismatch')`
    return id
  }

  // The function as the api calls it: the role of the application, the context of one organization and one person, in a transaction of its own
  async function settle(
    organizationId: string,
    purchaseId: string,
    keyId: string,
    reason: string,
    person: string,
    contextOrganizations: string = organizationId
  ): Promise<boolean> {
    const client = new pg.Client({ connectionString: connectionUrls().owner })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${DatabaseRoles.APP}`)
      await client.query(
        "SELECT set_config('app.organization_ids', $1, true), set_config('app.user_id', $2, true)",
        [contextOrganizations, person]
      )
      const answer = await client.query<{ changed: boolean }>(
        'SELECT fiscal_settle_unreadable_seller($1, $2, $3, $4) AS changed',
        [organizationId, purchaseId, keyId, reason]
      )
      await client.query('COMMIT')
      return answer.rows[0]?.changed === true
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      await client.end()
    }
  }
  const history = async (purchaseId: string): Promise<HistoryRow[]> =>
    owner.$queryRaw<
      HistoryRow[]
    >`SELECT key_id, reason, decided_by, decided_at, organization_id FROM excluded_subject_seller_index_decisions
       WHERE purchase_id = ${purchaseId} ORDER BY decided_at, id`

  it('keeps both decisions when a mark is decided again under another key, with who, when and why of each', async () => {
    const purchaseId = await flagged(ctx.orgA.id)
    expect(await settle(ctx.orgA.id, purchaseId, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(true)
    const first = await history(purchaseId)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      key_id: KEY_ONE,
      reason: 'key_lost',
      decided_by: ctx.adminA.id,
      organization_id: ctx.orgA.id
    })
    // A rotation made the first decision stale: another person decides again under the next key, for another reason
    expect(await settle(ctx.orgA.id, purchaseId, KEY_TWO, 'seller_unknown', ctx.adminB.id)).toBe(
      true
    )
    const both = await history(purchaseId)
    expect(both.map(row => [row.key_id, row.reason, row.decided_by])).toEqual([
      [KEY_ONE, 'key_lost', ctx.adminA.id],
      [KEY_TWO, 'seller_unknown', ctx.adminB.id]
    ])
    // The first row is exactly what it was: nothing overwrote it
    expect(both[0]).toEqual(first[0])
    // The mark holds the last decision, and it is the last row of the history
    const [mark] = await owner.excludedSubjectSellerIndexMark.findMany({ where: { purchaseId } })
    expect(mark).toMatchObject({
      settledKeyId: KEY_TWO,
      settleReason: 'seller_unknown',
      settledBy: ctx.adminB.id
    })
    expect(mark?.settledAt?.getTime()).toBe(both[1]?.decided_at.getTime())
  })

  it('writes nothing when the function changes nothing: the same key again, a seller that is not flagged, a purchase of another organization', async () => {
    const purchaseId = await flagged(ctx.orgA.id)
    expect(await settle(ctx.orgA.id, purchaseId, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(true)
    // The same key: the decision stands, it is refused (false) and the history is the same
    expect(await settle(ctx.orgA.id, purchaseId, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(false)
    expect(await history(purchaseId)).toHaveLength(1)
    // A purchase that the sweep never flagged
    const unflagged = randomUUID()
    expect(await settle(ctx.orgA.id, unflagged, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(false)
    expect(await history(unflagged)).toHaveLength(0)
  })

  it('does not decide, nor write a row, for an organization that is not in the context of the caller', async () => {
    const ofB = await flagged(ctx.orgB.id)
    await expect(
      settle(ctx.orgB.id, ofB, KEY_ONE, 'key_lost', ctx.adminA.id, ctx.orgA.id)
    ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
    expect(await history(ofB)).toHaveLength(0)
    // The organization of the purchase is the one that is named: the one of the context with another organization's purchase changes nothing
    expect(await settle(ctx.orgA.id, ofB, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(false)
    expect(await history(ofB)).toHaveLength(0)
    const [mark] = await owner.excludedSubjectSellerIndexMark.findMany({
      where: { purchaseId: ofB }
    })
    expect(mark?.settledAt).toBeNull()
  })

  // The policy only binds the application role when the database is enforced (TEST_RLS_ENFORCE=1: the jobs `rls-enforced-*`); without it the
  // role sees every row by design, so the case would assert the opposite of what the database does
  const itEnforced = rlsEnforcementRequested() ? it : it.skip
  itEnforced('shows an organization only its own history, as the application role', async () => {
    const ofA = await flagged(ctx.orgA.id)
    const ofB = await flagged(ctx.orgB.id)
    expect(await settle(ctx.orgA.id, ofA, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(true)
    expect(await settle(ctx.orgB.id, ofB, KEY_ONE, 'key_lost', ctx.adminB.id)).toBe(true)
    const client = new pg.Client({ connectionString: connectionUrls().app })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
      const seen = await client.query<{ purchase_id: string }>(
        'SELECT purchase_id FROM excluded_subject_seller_index_decisions WHERE purchase_id = ANY($1)',
        [[ofA, ofB]]
      )
      expect(seen.rows.map(row => row.purchase_id)).toEqual([ofA])
      await client.query('ROLLBACK')
    } finally {
      await client.end()
    }
  })

  it('is written by the function and by nobody else: the application roles hold no write on it, and the owner cannot change or remove a row either', async () => {
    const purchaseId = await flagged(ctx.orgA.id)
    expect(await settle(ctx.orgA.id, purchaseId, KEY_ONE, 'key_lost', ctx.adminA.id)).toBe(true)
    for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
      for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        const held = await owner.$queryRawUnsafe<{ ok: boolean }[]>(
          `SELECT has_table_privilege($1, 'excluded_subject_seller_index_decisions', $2) AS ok`,
          role,
          privilege
        )
        expect(held[0]?.ok).toBe(false)
      }
      const read = await owner.$queryRawUnsafe<{ ok: boolean }[]>(
        `SELECT has_table_privilege($1, 'excluded_subject_seller_index_decisions', 'SELECT') AS ok`,
        role
      )
      expect(read[0]?.ok).toBe(true)
    }
    // A statement of the application role by hand: refused (privilege), not just unused
    const app = new pg.Client({ connectionString: connectionUrls().app })
    await app.connect()
    try {
      await app.query('BEGIN')
      await app.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
      await expect(
        app.query(
          `INSERT INTO excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
           VALUES ($1, $2, $3, $4, 'key_lost', 'someone', now())`,
          [randomUUID(), ctx.orgA.id, purchaseId, KEY_TWO]
        )
      ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
    } finally {
      await app.query('ROLLBACK').catch(() => undefined)
      await app.end()
    }
    await expect(
      owner.$executeRaw`UPDATE excluded_subject_seller_index_decisions SET reason = 'other_reason' WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
    ).rejects.toThrow(IMMUTABLE)
    await expect(
      owner.$executeRaw`DELETE FROM excluded_subject_seller_index_decisions WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
    ).rejects.toThrow(IMMUTABLE)
    // On a connection of its own and in a transaction that is always rolled back: with the trigger missing the TRUNCATE would empty the shared table
    const raw = new pg.Client({ connectionString: connectionUrls().owner })
    await raw.connect()
    try {
      await raw.query('BEGIN')
      await expect(
        raw.query('TRUNCATE TABLE excluded_subject_seller_index_decisions')
      ).rejects.toThrow(IMMUTABLE)
    } finally {
      await raw.query('ROLLBACK').catch(() => undefined)
      await raw.end()
    }
    expect(await history(purchaseId)).toHaveLength(1)
  })

  it('checks the key and the reason of a row in the database too', async () => {
    const purchaseId = await flagged(ctx.orgA.id)
    await expect(
      owner.$executeRaw`INSERT INTO excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
        VALUES (${randomUUID()}, ${ctx.orgA.id}, ${purchaseId}, 'not-a-key', 'key_lost', 'someone', now())`
    ).rejects.toThrow(/chk_seller_index_decisions_key/u)
    await expect(
      owner.$executeRaw`INSERT INTO excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
        VALUES (${randomUUID()}, ${ctx.orgA.id}, ${purchaseId}, ${KEY_ONE}, 'Free text with spaces', 'someone', now())`
    ).rejects.toThrow(/chk_seller_index_decisions_reason/u)
  })
})
