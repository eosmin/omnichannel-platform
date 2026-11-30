import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions } from '@platform/core/auth'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import {
  CodStatus,
  RemittanceStatus,
  ShipmentStatus,
  SurplusDecisionReason,
  SurplusHoldStatus
} from '@platform/core/domain'
import { ErrorCodes, HttpStatusCodes } from '@platform/core/errors'

import { createCarrierConnection, createShipment } from '../builders'
import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const OK = 200
const CREATED = 201
const DAY_MS = 24 * 60 * 60 * 1000
const errorCode = (body: unknown): string | undefined =>
  (body as { error?: { code?: string } }).error?.code

// The surplus of a remittance (TDD_18 §4.2 E5b, Step 4B.8b-2c PR5) through the api: a confirmation holds what a line reported over its guide and over the
// cap of the connection; a person decides it once, with the permission to move money; voiding the remittance closes what nobody decided and refuses what
// somebody did.
describe('The surplus of a remittance (api)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let connectionId = ''
  let decider: ReturnType<typeof api>
  let viewer: ReturnType<typeof api>
  let counter = 0

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    connectionId = (await createCarrierConnection(owner, { storeId: ctx.storeA.id, prefix: 'SP' }))
      .id
    decider = api(
      app,
      await actorWithPermissions(owner, app, {
        prefix,
        name: 'surplus-decider',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        permissions: [
          Permissions.REMITTANCES_VIEW,
          Permissions.REMITTANCES_MANAGE,
          Permissions.FINANCE_MOVE_MONEY
        ]
      }),
      ctx.storeA
    )
    // Manages remittances but may not move money: the decision is not his
    viewer = api(
      app,
      await actorWithPermissions(owner, app, {
        prefix,
        name: 'surplus-viewer',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        permissions: [Permissions.REMITTANCES_VIEW, Permissions.REMITTANCES_MANAGE]
      }),
      ctx.storeA
    )
  })
  afterEach(async () => {
    await owner.carrierConnection.update({
      where: { id: connectionId },
      data: { surplusCapCents: 0 }
    })
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  // A delivered guide expecting `expected`, confirmed in a remittance that reports `reported` for it
  async function confirmedWith(expected: number, reported: number) {
    counter += 1
    const guideNumber = `SP-${counter}-${prefix.slice(-4)}`
    const shipment = await createShipment(owner, {
      storeId: ctx.storeA.id,
      connectionId,
      guideNumber,
      status: ShipmentStatus.DELIVERED,
      codAmountCents: expected,
      codExpectedCents: expected,
      codStatus: CodStatus.PENDING_REMITTANCE,
      deliveredAt: new Date(Date.now() - 3 * DAY_MS)
    })
    const made = await decider
      .post(ApiRoutes.remittances.list)
      .send({ connectionId, lines: [{ guideNumber, reportedCents: reported }] })
    expect(made.status).toBe(CREATED)
    const id = (made.body as { id: string }).id
    const confirmed = await decider.post(ApiRoutes.remittances.confirm(id)).send({})
    expect(confirmed.status).toBe(OK)
    const holds = await owner.codSurplusHold.findMany({ where: { remittanceId: id } })
    return { remittanceId: id, shipmentId: shipment.id, holds }
  }
  const decide = (holdId: string, decision: string, reason: string, client = decider) =>
    client.post(ApiRoutes.remittances.surplusDecide(holdId)).send({ decision, reason })

  describe('holding it', () => {
    it('holds the whole surplus of a line over the cap, with the cap it was held against, and nothing for a line that is exact or short', async () => {
      const exact = await confirmedWith(1000, 1000)
      const short = await confirmedWith(1000, 900)
      const over = await confirmedWith(2000, 2300)
      expect(exact.holds).toEqual([])
      expect(short.holds).toEqual([])
      expect(over.holds).toHaveLength(1)
      expect(over.holds[0]).toMatchObject({
        surplusCents: 300,
        capCents: 0,
        status: SurplusHoldStatus.PENDING,
        shipmentId: over.shipmentId,
        storeId: ctx.storeA.id,
        organizationId: ctx.orgA.id,
        decidedBy: null,
        decidedAt: null,
        reasonCode: null
      })
    })

    it('lets a surplus up to the cap through, and holds all of one over it', async () => {
      await owner.carrierConnection.update({
        where: { id: connectionId },
        data: { surplusCapCents: 500 }
      })
      const atCap = await confirmedWith(2000, 2500)
      const overCap = await confirmedWith(2000, 2501)
      expect(atCap.holds).toEqual([])
      expect(overCap.holds).toHaveLength(1)
      expect(overCap.holds[0]).toMatchObject({ surplusCents: 501, capCents: 500 })
    })
  })

  describe('deciding it', () => {
    it('lists the pending ones (no-store) and decides each ONCE, as the person of the request', async () => {
      const { holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const listed = await decider.get(ApiRoutes.remittances.surplusHolds)
      expect(listed.status).toBe(OK)
      expect(listed.headers['cache-control']).toContain('no-store')
      expect((listed.body as { data: { id: string }[] }).data.map(row => row.id)).toContain(hold.id)

      const approved = await decide(hold.id, 'approve', SurplusDecisionReason.CARRIER_CONFIRMED)
      expect(approved.status).toBe(OK)
      expect(approved.body).toMatchObject({
        id: hold.id,
        status: SurplusHoldStatus.APPROVED,
        reasonCode: SurplusDecisionReason.CARRIER_CONFIRMED
      })
      const row = await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })
      const person = await owner.membership.findFirstOrThrow({
        where: { storeId: ctx.storeA.id, user: { email: { contains: 'surplus-decider' } } },
        select: { userId: true }
      })
      expect(row.decidedBy).toBe(person.userId)

      const [audited] = await waitForAuditEntries(owner, {
        action: AuditAction.REMITTANCE_SURPLUS_DECIDED,
        resourceId: holds[0]?.remittanceId ?? ''
      })
      expect(audited?.metadata).toEqual({
        holdId: hold.id,
        decision: 'approve',
        reason: SurplusDecisionReason.CARRIER_CONFIRMED,
        surplusCents: 300
      })
      const again = await decide(hold.id, 'reject', SurplusDecisionReason.CARRIER_ERROR)
      expect(again.status).toBe(HttpStatusCodes.CONFLICT)
      expect(errorCode(again.body)).toBe(ErrorCodes.SURPLUS_HOLD_ALREADY_DECIDED)
      expect(
        (await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status
      ).toBe(SurplusHoldStatus.APPROVED)
      const stillListed = await decider.get(ApiRoutes.remittances.surplusHolds)
      expect(
        (stillListed.body as { data: { id: string }[] }).data.map(item => item.id)
      ).not.toContain(hold.id)
    })

    it('asks for the permission to move money, and refuses a body that names who decides or a reason that does not fit', async () => {
      const { holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const denied = await decide(
        hold.id,
        'approve',
        SurplusDecisionReason.CARRIER_CONFIRMED,
        viewer
      )
      expect(denied.status).toBe(HttpStatusCodes.FORBIDDEN)
      for (const body of [
        { decision: 'approve', reason: SurplusDecisionReason.CARRIER_ERROR },
        { decision: 'reject', reason: SurplusDecisionReason.CARRIER_CONFIRMED },
        { decision: 'approve', reason: SurplusDecisionReason.REMITTANCE_VOIDED },
        { decision: 'approve', reason: 'because' },
        {
          decision: 'approve',
          reason: SurplusDecisionReason.CARRIER_CONFIRMED,
          decidedBy: 'someone-else'
        }
      ]) {
        const refused = await decider.post(ApiRoutes.remittances.surplusDecide(hold.id)).send(body)
        expect(refused.status).toBe(HttpStatusCodes.BAD_REQUEST)
      }
      expect(
        (await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status
      ).toBe(SurplusHoldStatus.PENDING)
    })

    it('is private to the store: another store neither sees nor decides it', async () => {
      const { holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const stranger = api(app, ctx.adminB, ctx.storeB)
      const listed = await stranger.get(ApiRoutes.remittances.surplusHolds)
      expect((listed.body as { data: { id: string }[] }).data.map(row => row.id)).not.toContain(
        hold.id
      )
      const refused = await stranger
        .post(ApiRoutes.remittances.surplusDecide(hold.id))
        .send({ decision: 'approve', reason: SurplusDecisionReason.CARRIER_CONFIRMED })
      expect(refused.status).toBe(HttpStatusCodes.NOT_FOUND)
      expect(
        (await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status
      ).toBe(SurplusHoldStatus.PENDING)
    })
  })

  // A SECOND STORE OF THE SAME ORGANIZATION: the row policy lets the organization through, so what keeps the surplus of store A from store A2 is the store the
  // queries and the function are bound to
  describe('a sibling store of the same organization', () => {
    it('neither sees nor decides the surplus of the store of the hold', async () => {
      const { holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const sibling = api(
        app,
        await actorWithPermissions(owner, app, {
          prefix,
          name: 'surplus-sibling',
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA2.id,
          permissions: [
            Permissions.REMITTANCES_VIEW,
            Permissions.REMITTANCES_MANAGE,
            Permissions.FINANCE_MOVE_MONEY
          ]
        }),
        ctx.storeA2
      )
      const listed = await sibling.get(ApiRoutes.remittances.surplusHolds)
      expect(listed.status).toBe(OK)
      expect((listed.body as { data: { id: string }[] }).data.map(row => row.id)).not.toContain(
        hold.id
      )
      const refused = await sibling
        .post(ApiRoutes.remittances.surplusDecide(hold.id))
        .send({ decision: 'approve', reason: SurplusDecisionReason.CARRIER_CONFIRMED })
      expect(refused.status).toBe(HttpStatusCodes.NOT_FOUND)
      expect(
        (await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status
      ).toBe(SurplusHoldStatus.PENDING)
    })
  })

  describe('voiding the remittance', () => {
    it('closes the surplus nobody decided, with the reason of the system, and then it cannot be approved', async () => {
      const { remittanceId, holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const voided = await decider.post(ApiRoutes.remittances.void(remittanceId)).send({})
      expect(voided.status).toBe(OK)
      expect(
        (await owner.codRemittance.findUniqueOrThrow({ where: { id: remittanceId } })).status
      ).toBe(RemittanceStatus.VOIDED)
      expect(
        await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })
      ).toMatchObject({
        status: SurplusHoldStatus.REJECTED,
        reasonCode: SurplusDecisionReason.REMITTANCE_VOIDED
      })
      const approve = await decide(hold.id, 'approve', SurplusDecisionReason.CARRIER_CONFIRMED)
      expect(approve.status).toBe(HttpStatusCodes.CONFLICT)
    })

    // The VOID side of the race: a decision that is ahead holds the row of the remittance (shared) and the void, which asks for it exclusive, must WAIT for it
    // and only then count what was decided; a void that did not take the lock would finish at once, whatever the decision does next.
    it('waits for a decision that is ahead of it and sees what it decided', async () => {
      const { remittanceId, holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      const decision = new pg.Client({ connectionString: connectionUrls().owner })
      await decision.connect()
      try {
        await decision.query('BEGIN')
        await decision.query('SELECT 1 FROM cod_remittances WHERE id = $1 FOR SHARE', [
          remittanceId
        ])
        let done: { status: number; body: unknown } | null = null
        const voiding = decider
          .post(ApiRoutes.remittances.void(remittanceId))
          .send({})
          .then(response => {
            done = { status: response.status, body: response.body }
          })
        await new Promise(resolve => setTimeout(resolve, 700))
        expect(done).toBeNull()
        // The decision lands (as the function would write it) and commits: the void then counts it and is refused
        await decision.query(
          `SELECT decide_cod_surplus_hold($1, $2, 'approved', 'someone', 'carrier_confirmed')`,
          [hold.id, ctx.storeA.id]
        )
        await decision.query('COMMIT')
        await voiding
        expect((done as unknown as { status: number }).status).toBe(HttpStatusCodes.CONFLICT)
        expect(
          (await owner.codRemittance.findUniqueOrThrow({ where: { id: remittanceId } })).status
        ).toBe(RemittanceStatus.CONFIRMED)
      } finally {
        await decision.end()
      }
    })

    it('is refused while a surplus of it was APPROVED too', async () => {
      const { remittanceId, holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      expect(
        (await decide(hold.id, 'approve', SurplusDecisionReason.CARRIER_CONFIRMED)).status
      ).toBe(OK)
      const refused = await decider.post(ApiRoutes.remittances.void(remittanceId)).send({})
      expect(refused.status).toBe(HttpStatusCodes.CONFLICT)
      expect(errorCode(refused.body)).toBe(ErrorCodes.REMITTANCE_HAS_APPROVED_SURPLUS)
      expect(
        (await owner.codRemittance.findUniqueOrThrow({ where: { id: remittanceId } })).status
      ).toBe(RemittanceStatus.CONFIRMED)
    })

    it('is refused while a surplus of it was decided: its entry is not reversed by the void', async () => {
      const { remittanceId, holds } = await confirmedWith(2000, 2300)
      const hold = holds[0]
      if (hold === undefined) throw new Error('no hold')
      expect((await decide(hold.id, 'reject', SurplusDecisionReason.CARRIER_ERROR)).status).toBe(OK)
      const refused = await decider.post(ApiRoutes.remittances.void(remittanceId)).send({})
      expect(refused.status).toBe(HttpStatusCodes.CONFLICT)
      expect(errorCode(refused.body)).toBe(ErrorCodes.REMITTANCE_HAS_APPROVED_SURPLUS)
      expect(
        (await owner.codRemittance.findUniqueOrThrow({ where: { id: remittanceId } })).status
      ).toBe(RemittanceStatus.CONFIRMED)
    })
  })
})
