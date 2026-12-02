import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { connectionUrls, DatabaseRoles, type OwnerClient } from '@platform/core/database-testing'
import {
  CodStatus,
  RemittanceLineOutcome,
  RemittanceStatus,
  ShipmentStatus
} from '@platform/core/domain'

import { createShipment } from '../builders'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

const TABLE = 'cod_surplus_holds'
const DECIDE = 'decide_cod_surplus_hold(text, text, text, text, text)'

// What a role of the application can do with SQL of its own on the surplus a remittance reported over its guide (4B.8b-2c PR5): read and add through the
// confirmation, and decide ONCE through one function; never change, remove or empty a hold. The privileges are asked of the catalog and the statements run
// as the application role itself (the owner is stopped by the triggers, which are tried too), so a REVOKE, a trigger or a grant that goes missing fails here.
describe('the surplus holds: what an application role can do', () => {
  const prefix = newRunPrefix()
  const urls = connectionUrls()
  const clients: pg.Client[] = []
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext

  const connect = async (url: string): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
  })
  afterAll(async () => {
    await Promise.all(clients.map(client => client.end()))
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  // A line of a remittance of store A that reported $26.00 over the $21.02 it expected (what a hold is born of), with the facts a test bends
  async function aLine(
    over: { draft?: boolean; excluded?: boolean; expectedCents?: number | null } = {}
  ) {
    const shipment = await createShipment(owner, {
      storeId: ctx.storeA.id,
      status: ShipmentStatus.DELIVERED,
      codAmountCents: 2515,
      codStatus: CodStatus.PENDING_REMITTANCE,
      codExpectedCents: 2102
    })
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    const remittance = await owner.codRemittance.create({
      data: {
        storeId: ctx.storeA.id,
        connectionId: shipment.connectionId,
        status: over.draft === true ? RemittanceStatus.DRAFT : RemittanceStatus.CONFIRMED,
        createdBy: author.userId,
        ...(over.draft === true ? {} : { confirmedAt: new Date(), confirmedBy: author.userId })
      },
      select: { id: true }
    })
    const line = await owner.codRemittanceLine.create({
      data: {
        storeId: ctx.storeA.id,
        remittanceId: remittance.id,
        position: 1,
        shipmentId: shipment.id,
        guideNumber: `G-${remittance.id.slice(0, 8)}`,
        reportedCents: 2600,
        expectedCents: over.expectedCents === undefined ? 2102 : over.expectedCents,
        excluded: over.excluded === true,
        outcome: RemittanceLineOutcome.AMOUNT_DIFFERS
      }
    })
    return { shipment, remittanceId: remittance.id, line }
  }
  async function aHold() {
    const { shipment, remittanceId, line } = await aLine()
    return owner.codSurplusHold.create({
      data: {
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        remittanceId,
        lineId: line.id,
        shipmentId: shipment.id,
        surplusCents: 498,
        capCents: 0
      }
    })
  }

  it('holds no privilege to change, remove or empty it, for the application and for the worker', async () => {
    const owned = await connect(urls.owner)
    for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
      for (const privilege of ['UPDATE', 'DELETE', 'TRUNCATE']) {
        const { rows } = await owned.query<{ held: boolean }>(
          'SELECT has_table_privilege($1, $2, $3) AS held',
          [role, TABLE, privilege]
        )
        expect({ role, privilege, held: rows[0]?.held }).toEqual({ role, privilege, held: false })
      }
    }
  })

  it('lets the application and the worker run the decision, and nobody else: PUBLIC holds no EXECUTE', async () => {
    const owned = await connect(urls.owner)
    for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
      const { rows } = await owned.query<{ held: boolean }>(
        `SELECT has_function_privilege($1, '${DECIDE}', 'EXECUTE') AS held`,
        [role]
      )
      expect({ role, held: rows[0]?.held }).toEqual({ role, held: true })
    }
    const { rows } = await owned.query(
      `SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE p.proname = 'decide_cod_surplus_hold' AND a.grantee = 0`
    )
    expect(rows).toEqual([])
  })

  it('refuses a statement of the application role that changes, removes or empties a hold', async () => {
    const hold = await aHold()
    const application = await connect(urls.app)
    for (const statement of [
      `UPDATE ${TABLE} SET status = 'approved', decided_by = 'x', decided_at = now(), reason_code = 'carrier_confirmed' WHERE id = '${hold.id}'`,
      `DELETE FROM ${TABLE} WHERE id = '${hold.id}'`,
      `TRUNCATE ${TABLE}`
    ]) {
      await application.query('BEGIN')
      await expect(application.query(statement)).rejects.toMatchObject({ code: '42501' })
      await application.query('ROLLBACK')
    }
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'pending'
    )
  })

  it('refuses a hold the application role writes that is not the surplus of a confirmed line of that store', async () => {
    const hold = await aHold()
    const application = await connect(urls.app)
    type Over = Partial<Record<string, string | number>>
    const insertFor = (
      facts: { remittanceId: string; lineId: string; shipmentId: string },
      over: Over
    ): Promise<unknown> => {
      const row = {
        id: randomUUID(),
        organization_id: ctx.orgA.id,
        store_id: ctx.storeA.id,
        remittance_id: facts.remittanceId,
        line_id: facts.lineId,
        shipment_id: facts.shipmentId,
        surplus_cents: 498,
        cap_cents: 0,
        ...over
      }
      return application.query(
        `INSERT INTO ${TABLE} (id, organization_id, store_id, remittance_id, line_id, shipment_id, surplus_cents, cap_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        Object.values(row)
      )
    }
    const refused = async (promise: () => Promise<unknown>): Promise<void> => {
      await application.query('BEGIN')
      try {
        await expect(promise()).rejects.toThrow(/COD_SURPLUS_HOLD_UNBOUND/u)
      } finally {
        // A failed check leaves the transaction open: close it so the cases after this one are not spoiled by it
        await application.query('ROLLBACK')
      }
    }
    // A made-up amount, ids that name nothing, the organization of another store and a cap the connection does not have: each one is refused
    for (const over of [
      { surplus_cents: 499 },
      { line_id: randomUUID(), remittance_id: randomUUID(), shipment_id: randomUUID() },
      { organization_id: ctx.orgB.id },
      { store_id: ctx.storeB.id },
      { cap_cents: 100, surplus_cents: 498 }
    ]) {
      await refused(() => insertFor(hold, over))
    }
    // Only the shipment is wrong: a real one, of another line (the facts of a line with no hold yet, so nothing else stops the insert but the comparison)
    const unbound = await aLine()
    await refused(() =>
      insertFor(
        {
          remittanceId: unbound.remittanceId,
          lineId: unbound.line.id,
          shipmentId: hold.shipmentId
        },
        {}
      )
    )
    // A line that is not one a hold may be born of: of a remittance still a draft, left out of the confirmation, or with no amount expected
    for (const bent of [{ draft: true }, { excluded: true }, { expectedCents: null }]) {
      const line = await aLine(bent)
      await refused(() =>
        insertFor({ ...line, lineId: line.line.id, shipmentId: line.shipment.id }, {})
      )
    }
    // A hold is born pending: one that arrives already decided is refused whatever its facts
    const decided = await aLine()
    await application.query('BEGIN')
    await expect(
      application.query(
        `INSERT INTO ${TABLE} (id, organization_id, store_id, remittance_id, line_id, shipment_id, surplus_cents, cap_cents, status, decided_by, decided_at, reason_code)
         VALUES ($1, $2, $3, $4, $5, $6, 498, 0, 'approved', 'x', now(), 'carrier_confirmed')`,
        [
          randomUUID(),
          ctx.orgA.id,
          ctx.storeA.id,
          decided.remittanceId,
          decided.line.id,
          decided.shipment.id
        ]
      )
    ).rejects.toThrow(/COD_SURPLUS_HOLD_UNBOUND/u)
    await application.query('ROLLBACK')
    // One hold per line: the genuine copy reaches the unique index (as the owner, whose statement the row policy does not stop first) and is refused there
    const owned = await connect(urls.owner)
    await owned.query('BEGIN')
    await expect(
      owned.query(
        `INSERT INTO ${TABLE} (id, organization_id, store_id, remittance_id, line_id, shipment_id, surplus_cents, cap_cents)
         VALUES ($1, $2, $3, $4, $5, $6, 498, 0)`,
        [randomUUID(), ctx.orgA.id, ctx.storeA.id, hold.remittanceId, hold.lineId, hold.shipmentId]
      )
    ).rejects.toThrow(/cod_surplus_holds_line_id_key/u)
    await owned.query('ROLLBACK')
  })

  it('decides through the function ONCE, and then not even the owner can undo, change or remove it', async () => {
    const hold = await aHold()
    const application = await connect(urls.app)
    const decide = async (client: pg.Client, decision: string, reason: string): Promise<string> =>
      (
        await client.query<{ result: string }>(
          'SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5) AS result',
          [hold.id, ctx.storeA.id, decision, 'someone', reason]
        )
      ).rows[0]?.result ?? ''
    expect(await decide(application, 'approved', 'carrier_confirmed')).toBe('approved')
    expect(await decide(application, 'rejected', 'carrier_error')).toBe('already_decided')
    const decided = await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })
    expect(decided).toMatchObject({
      status: 'approved',
      decidedBy: 'someone',
      reasonCode: 'carrier_confirmed'
    })
    expect(decided.decidedAt).not.toBeNull()

    const owned = await connect(urls.owner)
    for (const statement of [
      `UPDATE ${TABLE} SET status = 'pending', decided_by = NULL, decided_at = NULL, reason_code = NULL WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET status = 'rejected', reason_code = 'carrier_error' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET surplus_cents = 1 WHERE id = '${hold.id}'`,
      `DELETE FROM ${TABLE} WHERE id = '${hold.id}'`,
      `TRUNCATE ${TABLE}`
    ]) {
      await owned.query('BEGIN')
      await expect(owned.query(statement)).rejects.toThrow(
        /COD_SURPLUS_HOLD_IMMUTABLE|chk_cod_surplus/u
      )
      await owned.query('ROLLBACK')
    }
  })

  it('a PENDING hold stays pending when it is changed any other way, and the amount and the line never move, not even in the move that decides it', async () => {
    const hold = await aHold()
    const owned = await connect(urls.owner)
    const decide = `status = 'approved', decided_by = 'x', decided_at = now(), reason_code = 'carrier_confirmed'`
    // Changing a pending hold without deciding it, and deciding it while changing what it is of: each one is refused by the trigger itself, by name
    for (const statement of [
      `UPDATE ${TABLE} SET surplus_cents = 1 WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET store_id = '${ctx.storeB.id}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, id = '${randomUUID()}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, surplus_cents = 1 WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, cap_cents = 1 WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, store_id = '${ctx.storeB.id}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, organization_id = '${ctx.orgB.id}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, line_id = '${randomUUID()}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, remittance_id = '${randomUUID()}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, shipment_id = '${randomUUID()}' WHERE id = '${hold.id}'`,
      `UPDATE ${TABLE} SET ${decide}, created_at = now() - interval '1 day' WHERE id = '${hold.id}'`
    ]) {
      await owned.query('BEGIN')
      await expect(owned.query(statement)).rejects.toThrow(/COD_SURPLUS_HOLD_IMMUTABLE/u)
      await owned.query('ROLLBACK')
    }
    // The same decision with nothing else changed is the one move that passes
    await owned.query('BEGIN')
    await owned.query(`UPDATE ${TABLE} SET ${decide} WHERE id = '${hold.id}'`)
    await owned.query('ROLLBACK')
  })

  it('refuses a reason that does not fit the decision, and a decision that is not one', async () => {
    const hold = await aHold()
    const application = await connect(urls.app)
    for (const [decision, reason] of [
      ['approved', 'carrier_error'],
      ['rejected', 'carrier_confirmed']
    ]) {
      await application.query('BEGIN')
      await expect(
        application.query('SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5)', [
          hold.id,
          ctx.storeA.id,
          decision,
          'someone',
          reason
        ])
      ).rejects.toThrow(/chk_cod_surplus_holds_decision/u)
      await application.query('ROLLBACK')
    }
    // The reason of the void on an APPROVAL, with the remittance voided (so the rule of the state lets it through): the table itself still refuses it
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    const voided = await aHold()
    await owner.codRemittance.update({
      where: { id: voided.remittanceId },
      data: { status: RemittanceStatus.VOIDED, voidedAt: new Date(), voidedBy: author.userId }
    })
    await application.query('BEGIN')
    await expect(
      application.query('SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5)', [
        voided.id,
        ctx.storeA.id,
        'approved',
        'someone',
        'remittance_voided'
      ])
    ).rejects.toThrow(/chk_cod_surplus_holds_decision/u)
    await application.query('ROLLBACK')
    await application.query('BEGIN')
    await expect(
      application.query('SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5)', [
        hold.id,
        ctx.storeA.id,
        'pending',
        'someone',
        'carrier_error'
      ])
    ).rejects.toThrow(/COD_SURPLUS_HOLD_DECISION/u)
    await application.query('ROLLBACK')
  })

  // The reason of the system and the state of the remittance go together in the database: a statement of the application role cannot close a LIVE surplus with the
  // reason of a void (no entry would follow), and a person decides nothing of a remittance that is not confirmed.
  it('closes a surplus with the reason of the void only when its remittance is not confirmed', async () => {
    const hold = await aHold()
    const application = await connect(urls.app)
    const call = (
      decision: string,
      reason: string,
      by = 'someone'
    ): Promise<{ rows: { result: string }[] }> =>
      application.query<{ result: string }>(
        'SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5) AS result',
        [hold.id, ctx.storeA.id, decision, by, reason]
      )
    await application.query('BEGIN')
    await expect(call('rejected', 'remittance_voided')).rejects.toThrow(
      /COD_SURPLUS_HOLD_DECISION/u
    )
    await application.query('ROLLBACK')
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'pending'
    )
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    await owner.codRemittance.update({
      where: { id: hold.remittanceId },
      data: { status: RemittanceStatus.VOIDED, voidedAt: new Date(), voidedBy: author.userId }
    })
    // Now a person decides nothing of it (either way), and the reason of the void closes it
    expect((await call('rejected', 'carrier_error')).rows[0]?.result).toBe('remittance_voided')
    expect((await call('approved', 'carrier_confirmed')).rows[0]?.result).toBe('remittance_voided')
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'pending'
    )
    expect((await call('rejected', 'remittance_voided')).rows[0]?.result).toBe('rejected')
  })

  // The void of a remittance and the approval of its surplus, at the same time: A is the void (it holds the row of the remittance), B is the approval. B
  // must WAIT for A and then find the remittance voided; it must never read it as confirmed and approve a surplus of a remittance that is gone.
  it('makes an approval that races the void of its remittance wait for it and find it voided', async () => {
    const hold = await aHold()
    const voider = await connect(urls.owner)
    const decider = await connect(urls.app)
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    await voider.query('BEGIN')
    await voider.query('SELECT 1 FROM cod_remittances WHERE id = $1 FOR UPDATE', [
      hold.remittanceId
    ])
    let answer: string | null = null
    const approval = decider
      .query<{ result: string }>('SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5) AS result', [
        hold.id,
        ctx.storeA.id,
        'approved',
        'someone',
        'carrier_confirmed'
      ])
      .then(result => {
        answer = result.rows[0]?.result ?? ''
      })
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(answer).toBeNull()
    await voider.query(
      `UPDATE cod_remittances SET status = 'voided', voided_at = now(), voided_by = $2 WHERE id = $1`,
      [hold.remittanceId, author.userId]
    )
    await voider.query('COMMIT')
    await approval
    expect(answer).toBe('remittance_voided')
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'pending'
    )
  })

  // Two clients, two connections, no lock taken first: an approval and a rejection of the same hold, at the same time. Exactly one wins, whoever it is, and
  // the other is told it was decided; the hold ends with the winner's decision and nothing of the loser's.
  it('lets exactly one of two simultaneous decisions win', async () => {
    const first = await connect(urls.app)
    const second = await connect(urls.app)
    for (let round = 0; round < 6; round += 1) {
      const hold = await aHold()
      const call = (client: pg.Client, decision: string, reason: string): Promise<string> =>
        client
          .query<{ result: string }>(
            'SELECT decide_cod_surplus_hold($1, $2, $3, $4, $5) AS result',
            [hold.id, ctx.storeA.id, decision, decision, reason]
          )
          .then(answer => answer.rows[0]?.result ?? '')
      const [a, b] = await Promise.all([
        call(first, 'approved', 'carrier_confirmed'),
        call(second, 'rejected', 'carrier_error')
      ])
      expect([a, b].sort()).toEqual(
        a === 'approved' || b === 'approved'
          ? ['already_decided', 'approved']
          : ['already_decided', 'rejected']
      )
      const final = await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })
      expect(final.status).toBe(a === 'approved' || b === 'approved' ? 'approved' : 'rejected')
      expect(final.decidedBy).toBe(final.status === 'approved' ? 'approved' : 'rejected')
    }
  })
})
