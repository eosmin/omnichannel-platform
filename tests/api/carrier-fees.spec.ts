import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions } from '@platform/core/auth'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  CarrierId,
  CodStatus,
  commissionCents,
  FinanceCountryCodes,
  OrderStatus,
  PaymentMethod,
  ShipmentStatus,
  ShippingPayer,
  ShippingPlugin
} from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import { CarrierRegistry } from '@platform/plugins/runtime'
import type { CarrierFeeSettings } from '@platform/plugins/sdk'

import {
  buildFakeCarrier,
  createInventoryLevel,
  createOrder,
  FAKE_CARRIER_API_KEY
} from '../builders'
import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const OK = 200
const CREATED = 201
const BAD_REQUEST = 400
const FORBIDDEN = 403
const NOT_FOUND = 404

const ADDRESS = { line1: 'Calle 1 #23', city: 'San Salvador', state: 'San Salvador', country: 'SV' }

interface ErrorBody {
  error: { code: string }
}
interface ConnectionBody {
  id: string
  chargeModel: string
  commissionBps: number | null
  serviceRatesCents: Record<string, number>
}

// What a carrier says the owner can agree with it: a commission and a price for a collected guide and for any other
const FEES: CarrierFeeSettings = {
  commission: true,
  rateServices: [
    { code: 'COLLECTED', labelKey: 'settings.carriers.rates.test.collected' },
    { code: 'PAID', labelKey: 'settings.carriers.rates.test.paid' }
  ],
  rateServiceOf: guide => (guide.cod ? 'COLLECTED' : 'PAID')
}

// Step 4.15 (PR 6): the commission and the rates per service of a connection are fields the carrier declares, kept with money rules
// (whole basis points and cents, in range, only for what the carrier declared), audited with their old and new value, and what a
// guide kept of them decides what a delivered cash-on-delivery guide is expected to bring (FUNC-H4).
describe('Settings → Carriers: commission and rates', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let counter = 0

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    const registry = app.get(CarrierRegistry, { strict: false })
    // Forza's id stands for the carrier that prices things; C807's, for one that declares nothing
    registry.register(
      buildFakeCarrier({ id: CarrierId.FORZA, feeSettings: FEES, reportsCost: false }).plugin
    )
    registry.register(buildFakeCarrier({ id: CarrierId.C807, mode: 'pickup_bound' }).plugin)
    await owner.warehouse.update({
      where: { id: ctx.warehouseA.id },
      data: { address: { line1: 'Bodega 1', city: 'Soyapango', country: 'SV' } }
    })
    const installed = await asAdmin()
      .post(ApiRoutes.plugins.install)
      .send({ pluginId: ShippingPlugin.ID })
    expect(installed.status).toBe(CREATED)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const asAdmin = () => api(app, ctx.adminA, ctx.storeA)
  const asAdminB = () => api(app, ctx.adminB, ctx.storeB)
  const codeOf = (body: unknown) => (body as ErrorBody).error.code
  const connect = (carrierId: string, over: Record<string, unknown> = {}) =>
    asAdmin()
      .post(ApiRoutes.carriers.create)
      .send({
        carrierId,
        credentials: { apiKey: FAKE_CARRIER_API_KEY },
        displayName: `${prefix}-carrier-${(counter += 1)}`,
        ...over
      })
  const made = (response: { status: number; body: unknown }): ConnectionBody => {
    expect(response.status).toBe(CREATED)
    return response.body as ConnectionBody
  }
  const edit = (id: string, body: Record<string, unknown>) =>
    asAdmin().patch(ApiRoutes.carriers.byId(id)).send(body)

  describe('what the carrier declares', () => {
    it('reaches the registry answer, and is empty for a carrier that declares nothing', async () => {
      const entries = (await asAdmin().get(ApiRoutes.carriers.registry)).body as {
        id: string
        feeSettings: { commission: boolean; rateServices: { code: string; labelKey: string }[] }
      }[]
      expect(entries.find(entry => entry.id === CarrierId.FORZA)?.feeSettings).toEqual({
        commission: true,
        rateServices: FEES.rateServices
      })
      expect(entries.find(entry => entry.id === CarrierId.C807)?.feeSettings).toEqual({
        commission: false,
        rateServices: []
      })
      expect(entries.find(entry => entry.id === CarrierId.LOCAL)?.feeSettings).toEqual({
        commission: false,
        rateServices: []
      })
    })
  })

  describe('connecting and editing', () => {
    it('keeps the commission and the rates it was given, and shows them back', async () => {
      const body = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300, PAID: 0 }
        })
      )
      expect(body.commissionBps).toBe(450)
      expect(body.serviceRatesCents).toEqual({ COLLECTED: 300, PAID: 0 })
      const row = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(row.commissionBps).toBe(450)
      expect(row.serviceRatesCents).toEqual({ COLLECTED: 300, PAID: 0 })
      const read = await asAdmin().get(ApiRoutes.carriers.byId(body.id))
      expect((read.body as ConnectionBody).commissionBps).toBe(450)
    })

    it('starts with none, and an edit changes only what it sends', async () => {
      const body = made(await connect(CarrierId.FORZA))
      expect(body.commissionBps).toBeNull()
      expect(body.serviceRatesCents).toEqual({})
      const first = (await edit(body.id, { commissionBps: 500 })).body as ConnectionBody
      expect(first.commissionBps).toBe(500)
      const second = (await edit(body.id, { serviceRatesCents: { COLLECTED: 250 } }))
        .body as ConnectionBody
      expect(second.commissionBps).toBe(500)
      expect(second.serviceRatesCents).toEqual({ COLLECTED: 250 })
      const cleared = (await edit(body.id, { commissionBps: null, serviceRatesCents: null }))
        .body as ConnectionBody
      expect(cleared.commissionBps).toBeNull()
      expect(cleared.serviceRatesCents).toEqual({})
    })

    it.each([
      ['a fraction of a basis point', { commissionBps: 4.5 }],
      ['a negative commission', { commissionBps: -1 }],
      ['a commission over the limit', { commissionBps: 5001 }],
      ['a rate with a fraction of a cent', { serviceRatesCents: { COLLECTED: 1.5 } }],
      ['a negative rate', { serviceRatesCents: { COLLECTED: -1 } }],
      ['a rate over the limit', { serviceRatesCents: { COLLECTED: 100_000_001 } }],
      ['a rate for a service the carrier did not declare', { serviceRatesCents: { OTHER: 100 } }],
      ['a rate under a key that is not a code', { serviceRatesCents: { 'a b': 100 } }]
    ])('refuses %s, on connect and on edit, and keeps what was there', async (_name, bad) => {
      expect((await connect(CarrierId.FORZA, bad)).status).toBe(BAD_REQUEST)
      const body = made(await connect(CarrierId.FORZA, { commissionBps: 300 }))
      const response = await edit(body.id, bad)
      expect(response.status).toBe(BAD_REQUEST)
      expect([ErrorCodes.VALIDATION_INVALID_INPUT, ErrorCodes.VALIDATION_FAILED]).toContain(
        codeOf(response.body)
      )
      const row = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(row.commissionBps).toBe(300)
    })

    it('refuses a commission or a rate for a carrier that declares none', async () => {
      expect((await connect(CarrierId.C807, { commissionBps: 100 })).status).toBe(BAD_REQUEST)
      expect((await connect(CarrierId.C807, { serviceRatesCents: { CCE: 100 } })).status).toBe(
        BAD_REQUEST
      )
      const body = made(await connect(CarrierId.C807))
      expect((await edit(body.id, { commissionBps: 100 })).status).toBe(BAD_REQUEST)
      // Clearing is always allowed
      expect((await edit(body.id, { commissionBps: null, serviceRatesCents: null })).status).toBe(
        OK
      )
    })

    it('keeps a commission of 0 as none for a carrier that takes no commission, so a form that sends its default is not refused', async () => {
      const body = made(await connect(CarrierId.C807, { commissionBps: 0 }))
      expect(body.commissionBps).toBeNull()
      expect((await edit(body.id, { commissionBps: 0 })).status).toBe(OK)
      const row = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(row.commissionBps).toBeNull()
      const priced = made(await connect(CarrierId.FORZA, { commissionBps: 0 }))
      expect(priced.commissionBps).toBe(0)
    })

    it('does not show a rate for a service the carrier no longer declares', async () => {
      const body = made(await connect(CarrierId.FORZA, { serviceRatesCents: { COLLECTED: 300 } }))
      await owner.carrierConnection.update({
        where: { id: body.id },
        data: { serviceRatesCents: { COLLECTED: 300, DROPPED: 50 } }
      })
      const read = (await asAdmin().get(ApiRoutes.carriers.byId(body.id))).body as ConnectionBody
      expect(read.serviceRatesCents).toEqual({ COLLECTED: 300 })
      // Sending the table back as it was read is accepted
      expect((await edit(body.id, { serviceRatesCents: read.serviceRatesCents })).status).toBe(OK)
    })

    it('audits each change with the old and the new value, and nothing when nothing changed', async () => {
      const body = made(await connect(CarrierId.FORZA, { commissionBps: 450 }))
      const [connected] = await waitForAuditEntries(owner, {
        action: AuditAction.CARRIER_FEES_CHANGED,
        resourceId: body.id
      })
      expect(connected?.metadata).toEqual({ commissionBps: { from: null, to: 450 } })

      await edit(body.id, { commissionBps: 450 })
      await edit(body.id, { commissionBps: 500, serviceRatesCents: { COLLECTED: 300 } })
      const entries = await waitForAuditEntries(
        owner,
        { action: AuditAction.CARRIER_FEES_CHANGED, resourceId: body.id },
        2
      )
      expect(entries).toHaveLength(2)
      // The edit that changed nothing wrote nothing, also a moment later
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.CARRIER_FEES_CHANGED, resourceId: body.id }
        })
      ).toBe(2)
      expect(entries.map(entry => entry.metadata)).toContainEqual({
        commissionBps: { from: 450, to: 500 },
        serviceRatesCents: { COLLECTED: { from: null, to: 300 } }
      })
      expect(entries.every(entry => entry.storeId === ctx.storeA.id)).toBe(true)
    })

    it('needs the permission to manage carriers, and keeps one store out of another', async () => {
      const body = made(await connect(CarrierId.FORZA))
      const viewer = await actorWithPermissions(owner, app, {
        prefix,
        name: 'fees-viewer',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        permissions: [Permissions.SHIPPING_VIEW]
      })
      const denied = await api(app, viewer, ctx.storeA)
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ commissionBps: 100 })
      expect(denied.status).toBe(FORBIDDEN)
      const other = await asAdminB()
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ commissionBps: 100 })
      expect(other.status).toBe(NOT_FOUND)
      const row = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(row.commissionBps).toBeNull()
    })

    // Step 4B.6b-2: what was agreed with a carrier is read, and agreed, with finance:view_carrier_fees, not with the permission to see
    // shipping (closes (c3)(i) of Step 4.15)
    it('shows the commission and the rates only to who may view the carrier fees, and lets only them agree them', async () => {
      const body = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300 }
        })
      )
      expect(body).toMatchObject({ commissionBps: 450, serviceRatesCents: { COLLECTED: 300 } })
      const as = async (
        name: string,
        permissions: readonly (typeof Permissions)[keyof typeof Permissions][]
      ) =>
        api(
          app,
          await actorWithPermissions(owner, app, {
            prefix,
            name,
            organizationId: ctx.orgA.id,
            storeId: ctx.storeA.id,
            permissions
          }),
          ctx.storeA
        )
      const shipping = await as('fees-shipping', [Permissions.SHIPPING_VIEW])
      const finance = await as('fees-finance', [
        Permissions.SHIPPING_VIEW,
        Permissions.FINANCE_VIEW_CARRIER_FEES
      ])
      const manager = await as('fees-manager', [
        Permissions.SHIPPING_VIEW,
        Permissions.SETTINGS_MANAGE_CARRIERS
      ])

      const hidden = { commissionBps: null, serviceRatesCents: {} }
      expect((await shipping.get(ApiRoutes.carriers.byId(body.id))).body).toMatchObject(hidden)
      const listed = (await shipping.get(ApiRoutes.carriers.list)).body as {
        data: { id: string; commissionBps: number | null }[]
      }
      expect(listed.data.find(row => row.id === body.id)?.commissionBps).toBeNull()
      expect((await finance.get(ApiRoutes.carriers.byId(body.id))).body).toMatchObject({
        commissionBps: 450,
        serviceRatesCents: { COLLECTED: 300 }
      })

      // A manager who cannot view the fees edits the rest of the connection and gets it back without them; naming a fee is refused
      const renamed = await manager
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ displayName: `${prefix}-renamed` })
      expect(renamed.status).toBe(OK)
      expect(renamed.body).toMatchObject(hidden)
      const refused = await manager
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ commissionBps: 100 })
      expect(refused.status).toBe(FORBIDDEN)
      const row = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(row.commissionBps).toBe(450)
    })
  })

  describe('how the carrier charges the guides (Step 4B.6b-4)', () => {
    it('starts invoiced, changes only with the permission to agree fees, refuses an unknown model or an unmapped advance, and audits the change', async () => {
      const body = made(await connect(CarrierId.FORZA))
      expect(body.chargeModel).toBe('invoiced')
      const as = async (
        name: string,
        permissions: readonly (typeof Permissions)[keyof typeof Permissions][]
      ) =>
        api(
          app,
          await actorWithPermissions(owner, app, {
            prefix,
            name,
            organizationId: ctx.orgA.id,
            storeId: ctx.storeA.id,
            permissions
          }),
          ctx.storeA
        )
      const manager = await as('model-manager', [
        Permissions.SHIPPING_VIEW,
        Permissions.SETTINGS_MANAGE_CARRIERS
      ])
      // A manager who cannot view the fees cannot move how the guides are charged: it decides what the books owe the carrier
      const refused = await manager
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ chargeModel: 'prepaid' })
      expect(refused.status).toBe(FORBIDDEN)
      expect((await edit(body.id, { chargeModel: 'free-for-all' })).status).toBe(BAD_REQUEST)
      const before = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(before.chargeModel).toBe('invoiced')

      // An organization whose books do not map the advance yet (none are set up here) cannot switch the model on: every guide would fail to post
      expect((await edit(body.id, { chargeModel: 'prepaid' })).status).toBe(BAD_REQUEST)
      const setup = await asAdmin()
        .post(ApiRoutes.finance.setup)
        .send({ countryCode: FinanceCountryCodes.EL_SALVADOR, accountingStartDate: '2020-01-01' })
      expect(setup.status).toBe(CREATED)

      const changed = await edit(body.id, { chargeModel: 'prepaid' })
      expect(changed.status).toBe(OK)
      expect(changed.body).toMatchObject({ chargeModel: 'prepaid' })
      const after = await owner.carrierConnection.findUniqueOrThrow({ where: { id: body.id } })
      expect(after.chargeModel).toBe('prepaid')
      const audited = await waitForAuditEntries(
        owner,
        { action: AuditAction.CARRIER_FEES_CHANGED, resourceId: body.id },
        1
      )
      expect(audited.map(row => row.metadata)).toContainEqual({
        chargeModel: { from: 'invoiced', to: 'prepaid' }
      })
    })
  })

  describe('what a guide keeps and what it is expected to bring', () => {
    async function deliveredGuide(
      connection: ConnectionBody,
      over: { payer?: ShippingPayer; payment?: string; deducts: boolean }
    ): Promise<{ id: string; cod: number | null }> {
      const order = await createOrder(owner, {
        storeId: ctx.storeA.id,
        status: OrderStatus.CONFIRMED,
        shippingAddress: ADDRESS,
        allocatedAt: ctx.warehouseA.id,
        paymentMethod: over.payment ?? PaymentMethod.CASH_ON_DELIVERY
      })
      await createInventoryLevel(owner, {
        storeId: ctx.storeA.id,
        productId: order.productId,
        warehouseId: ctx.warehouseA.id,
        onHand: 5,
        reserved: 1
      })
      expect((await edit(connection.id, { remittanceDeductsFee: over.deducts })).status).toBe(OK)
      const guide = await asAdmin()
        .post(ApiRoutes.shipments.forOrder(order.id))
        .send({
          connectionId: connection.id,
          ...(over.payer === undefined ? {} : { shippingPayer: over.payer })
        })
      expect(guide.status).toBe(CREATED)
      const id = (guide.body as { id: string }).id
      const delivered = await asAdmin()
        .post(ApiRoutes.shipments.status(id))
        .send({ status: ShipmentStatus.DELIVERED })
      expect(delivered.status).toBe(OK)
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      return { id, cod: row.codAmountCents }
    }

    it('keeps the rate and the commission it was made under, and the later edits never rewrite them', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300, PAID: 120 }
        })
      )
      const { id, cod } = await deliveredGuide(connection, { deducts: true })
      expect(cod).not.toBeNull()
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(row.carrierRateCents).toBe(300)
      expect(row.commissionBps).toBe(450)
      await edit(connection.id, { commissionBps: 100, serviceRatesCents: { COLLECTED: 999 } })
      const after = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(after.carrierRateCents).toBe(300)
      expect(after.commissionBps).toBe(450)
    })

    it('expects the amount minus the rate of the service and the commission when the connection deducts (FUNC-H4)', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300 }
        })
      )
      const { id, cod } = await deliveredGuide(connection, {
        deducts: true,
        payer: ShippingPayer.SENDER
      })
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      // 1,999 collected: 4.5 % is 89.955, 90 cents; minus the rate of 300
      expect(cod).toBe(1999)
      expect(row.codExpectedCents).toBe(1999 - 300 - 90)
      expect(row.codExpectedCents).toBe((cod ?? 0) - 300 - commissionCents(cod ?? 0, 450))
    })

    it('takes the commission but not the rate when the recipient pays the carrier', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300 }
        })
      )
      const { id, cod } = await deliveredGuide(connection, {
        deducts: true,
        payer: ShippingPayer.RECIPIENT
      })
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(cod).toBe(1999)
      expect(row.codExpectedCents).toBe(1999 - 90)
    })

    it('leaves the amount gross when the connection does not deduct, whatever was agreed', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300 }
        })
      )
      const { id, cod } = await deliveredGuide(connection, { deducts: false })
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(row.codExpectedCents).toBe(cod)
    })

    it('leaves the amount gross when nothing was agreed (what happened before this change)', async () => {
      const connection = made(await connect(CarrierId.FORZA))
      const { id, cod } = await deliveredGuide(connection, { deducts: true })
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(row.carrierRateCents).toBeNull()
      expect(row.commissionBps).toBeNull()
      expect(row.codExpectedCents).toBe(cod)
    })

    it('never goes below zero when the rate and the commission are above the amount', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 5000,
          serviceRatesCents: { COLLECTED: 99_999_999 }
        })
      )
      const { id } = await deliveredGuide(connection, { deducts: true })
      expect((await owner.shipment.findUniqueOrThrow({ where: { id } })).codExpectedCents).toBe(0)
    })

    it('keeps no rate for a prepaid order, and the amount of a prepaid order stays empty', async () => {
      const connection = made(
        await connect(CarrierId.FORZA, {
          commissionBps: 450,
          serviceRatesCents: { COLLECTED: 300, PAID: 120 }
        })
      )
      const { id } = await deliveredGuide(connection, {
        deducts: true,
        payment: PaymentMethod.CASH
      })
      const row = await owner.shipment.findUniqueOrThrow({ where: { id } })
      expect(row.codStatus).toBe(CodStatus.NOT_APPLICABLE)
      expect(row.codExpectedCents).toBeNull()
      expect(row.carrierRateCents).toBe(120)
    })
  })

  // The cap of the surplus (E5b) decides how much a carrier may report over a guide before it enters the books unseen: it is agreed with the fees AND by
  // someone who may move money, and the trail says from what to what, on the edit and on the connection of a new one.
  describe('the cap of the surplus of a remittance', () => {
    const asWith = async (
      name: string,
      permissions: readonly (typeof Permissions)[keyof typeof Permissions][]
    ) =>
      api(
        app,
        await actorWithPermissions(owner, app, {
          prefix,
          name,
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          permissions
        }),
        ctx.storeA
      )
    const cap = async (id: string): Promise<number> =>
      (await owner.carrierConnection.findUniqueOrThrow({ where: { id } })).surplusCapCents

    it('needs the permission to view carrier fees AND the one to move money, and changes nothing without both', async () => {
      const body = made(await connect(CarrierId.FORZA))
      expect(await cap(body.id)).toBe(0)
      const manage = Permissions.SETTINGS_MANAGE_CARRIERS
      for (const [name, permissions] of [
        ['cap-manage-only', [manage]],
        ['cap-no-money', [manage, Permissions.FINANCE_VIEW_CARRIER_FEES]],
        ['cap-no-fees', [manage, Permissions.FINANCE_MOVE_MONEY]]
      ] as const) {
        const denied = await (
          await asWith(name, permissions)
        )
          .patch(ApiRoutes.carriers.byId(body.id))
          .send({ surplusCapCents: 500 })
        expect({ name, status: denied.status }).toEqual({ name, status: FORBIDDEN })
        expect(await cap(body.id)).toBe(0)
      }
      const allowed = await (
        await asWith('cap-both', [
          manage,
          Permissions.FINANCE_VIEW_CARRIER_FEES,
          Permissions.FINANCE_MOVE_MONEY
        ])
      )
        .patch(ApiRoutes.carriers.byId(body.id))
        .send({ surplusCapCents: 500 })
      expect(allowed.status).toBe(OK)
      expect(allowed.body).toMatchObject({ surplusCapCents: 500 })
      expect(await cap(body.id)).toBe(500)
    })

    it('audits the change from and to, and nothing when the value is the same', async () => {
      const body = made(await connect(CarrierId.FORZA))
      expect((await edit(body.id, { surplusCapCents: 300 })).status).toBe(OK)
      const [changed] = await waitForAuditEntries(owner, {
        action: AuditAction.CARRIER_FEES_CHANGED,
        resourceId: body.id
      })
      expect(changed?.metadata).toEqual({ surplusCapCents: { from: 0, to: 300 } })
      // The same value, then a different one: when the entry of the LATER edit is on the trail the earlier one has had every chance to write its own, so
      // exactly two entries (0 to 300, 300 to 400) means the repeat wrote nothing. No fixed wait.
      expect((await edit(body.id, { surplusCapCents: 300 })).status).toBe(OK)
      expect((await edit(body.id, { surplusCapCents: 400 })).status).toBe(OK)
      const trail = await waitForAuditEntries(
        owner,
        { action: AuditAction.CARRIER_FEES_CHANGED, resourceId: body.id },
        2
      )
      expect(trail.map(row => row.metadata)).toEqual([
        { surplusCapCents: { from: 0, to: 300 } },
        { surplusCapCents: { from: 300, to: 400 } }
      ])
    })

    it('puts the cap of a new connection on the trail, and a new one with no cap writes nothing', async () => {
      const withCap = made(await connect(CarrierId.FORZA, { surplusCapCents: 250 }))
      expect(await cap(withCap.id)).toBe(250)
      const [born] = await waitForAuditEntries(owner, {
        action: AuditAction.CARRIER_FEES_CHANGED,
        resourceId: withCap.id
      })
      expect(born?.metadata).toEqual({ surplusCapCents: { from: 0, to: 250 } })
      const plain = made(await connect(CarrierId.FORZA))
      await new Promise(resolve => setTimeout(resolve, 300))
      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.CARRIER_FEES_CHANGED, resourceId: plain.id }
        })
      ).toBe(0)
    })

    it('refuses a cap that is negative, fractional or above the ceiling', async () => {
      const body = made(await connect(CarrierId.FORZA))
      for (const surplusCapCents of [-1, 1.5, 100_000_001]) {
        expect((await edit(body.id, { surplusCapCents })).status).toBe(BAD_REQUEST)
      }
      expect(await cap(body.id)).toBe(0)
    })
  })
})
