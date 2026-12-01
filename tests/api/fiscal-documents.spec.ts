import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { PinoLogger } from 'nestjs-pino'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions } from '@platform/core/auth'
import {
  CredentialCipher,
  fiscalDocumentPayloadAad,
  fiscalDocumentReceiverAad,
  fiscalDocumentVoidEventAad,
  isBoundSealed
} from '@platform/core/crypto'
import { DatabaseNull } from '@platform/core/database'
import { connectionUrls, DatabaseRoles, type OwnerClient } from '@platform/core/database-testing'
import {
  FiscalConflictReasons,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn,
  FiscalLimits,
  FiscalRejectionDeadlineState,
  FiscalRejectionReasons,
  FiscalVoidKind,
  OrderStatus,
  VoidEventStates
} from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import {
  Events,
  type FiscalDocumentRejectedPayload,
  type FiscalRetransmitDeadlinePayload
} from '@platform/core/events'
import { JobNames, QueueNames, submitFiscalDocumentJobId } from '@platform/core/queues'
import {
  fiscalDocumentUuid,
  FiscalDocumentsService,
  FiscalProviderRegistry
} from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID, SimulatorRules } from '@platform/fiscal/simulator'

import { createOrder } from '../builders'
import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { queueOf } from '../helpers/queue'
import { pinSessionZone } from '../helpers/session-zone'

const OK = 200
const BAD_REQUEST = 400
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409

const SECRET = 'not-a-real-signing-key-1234567890'
const ISSUER = {
  providerId: SIMULATOR_PROVIDER_ID,
  legalName: 'Isolation Issuer',
  taxId: 'ISSUER-TAX-ID',
  address: { line1: 'Calle 1', city: 'Ciudad' },
  environment: FiscalEnvironment.SANDBOX,
  issueOn: FiscalIssueOn.DELIVERED,
  credentials: { signingKey: SECRET }
}

describe('The fiscal documents (Step 4B.7)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService
  let emitter: EventEmitter2
  let restoreZone: () => void = () => undefined

  beforeAll(async () => {
    // Sessions outside UTC: the lease of an invalidation and the sweep of the notes must not read the clock of the session
    restoreZone = pinSessionZone()
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
    emitter = app.get(EventEmitter2)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
    restoreZone()
  })

  const asAdminA = () => api(app, ctx.adminA, ctx.storeA)
  const jobs = () => queueOf(app, QueueNames.HEAVY_PROCESSING).jobs

  // A delivered order of store A, with the tax snapshot of Step 4B.3b: 2 x $11.30 with 13 % in the price, $5.65 of shipping
  async function deliveredOrder(
    overrides: { shippingCents?: number; totalCents?: number; taxCents?: number } = {}
  ): Promise<{ id: string; storeId: string; orderNumber: string }> {
    const made = await createOrder(owner, { storeId: ctx.storeA.id })
    await owner.orderItem.update({
      where: { id: made.itemId },
      data: {
        quantity: 2,
        unitPriceCents: 1130,
        taxTreatment: 'taxed',
        taxRateBps: 1300,
        taxCents: 260
      }
    })
    const order = await owner.order.update({
      where: { id: made.id },
      data: {
        status: OrderStatus.DELIVERED,
        subtotalCents: 2260,
        shippingCents: 565,
        totalCents: 2825,
        taxCents: 325,
        pricesIncludeTax: true,
        deliveredAt: new Date(),
        ...overrides
      },
      select: { id: true, storeId: true, orderNumber: true }
    })
    return order
  }

  // The sale is delivered: the listener makes the document and queues its submission
  async function sale(
    overrides: { shippingCents?: number; totalCents?: number; taxCents?: number } = {}
  ): Promise<{ orderId: string; documentId: string }> {
    const order = await deliveredOrder(overrides)
    await emitter.emitAsync(Events.ORDER_STATUS_CHANGED, {
      storeId: order.storeId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      actor: { type: 'system', id: null },
      from: OrderStatus.SHIPPED,
      to: OrderStatus.DELIVERED,
      notifyCustomer: false
    })
    const document = await owner.fiscalDocument.findFirstOrThrow({
      where: { orderId: order.id },
      select: { id: true }
    })
    return { orderId: order.id, documentId: document.id }
  }

  const patchReceiver = (documentId: string, body: Record<string, unknown>) =>
    asAdminA().patch(ApiRoutes.fiscal.documents.receiver(documentId)).send(body)
  const statusOf = async (documentId: string): Promise<string> =>
    (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })).status

  describe('the issuer', () => {
    it('lists the providers of the deployment and refuses an issuer the provider rejects', async () => {
      const providers = await asAdminA().get(ApiRoutes.fiscal.providers)
      expect(providers.status).toBe(OK)
      const ids = (providers.body as { data: { id: string }[] }).data.map(row => row.id)
      expect(ids).toContain(SIMULATOR_PROVIDER_ID)

      const refused = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, credentials: { other: 'x' } })
      expect(refused.status).toBe(BAD_REQUEST)
      expect((refused.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_ISSUER_INVALID
      )

      const unknown = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, providerId: 'no-such-provider' })
      expect(unknown.status).toBe(CONFLICT)
      expect((unknown.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_PROVIDER_UNAVAILABLE
      )
    })

    it('keeps the credentials encrypted, never returns them and audits the field names only', async () => {
      const put = await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)
      expect(put.status).toBe(OK)
      expect(JSON.stringify(put.body)).not.toContain(SECRET)
      expect((put.body as { data: { credentialsSet: boolean } }).data.credentialsSet).toBe(true)
      const got = await asAdminA().get(ApiRoutes.fiscal.issuer)
      expect(JSON.stringify(got.body)).not.toContain(SECRET)

      const row = await owner.fiscalIssuer.findUniqueOrThrow({
        where: { organizationId: ctx.orgA.id }
      })
      expect(row.credentialsEncrypted).not.toBeNull()
      expect(Buffer.from(row.credentialsEncrypted ?? []).includes(Buffer.from(SECRET))).toBe(false)

      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_ISSUER_CHANGED,
        userId: ctx.adminA.id
      })
      expect(JSON.stringify(entries)).not.toContain(SECRET)
    })

    it('keeps the moment of issue when a change of the issuer does not name it, and starts at delivered', async () => {
      await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, issueOn: FiscalIssueOn.SHIPPED })
      const withoutIssueOn: Record<string, unknown> = { ...ISSUER }
      delete withoutIssueOn['issueOn']
      const again = await asAdminA().put(ApiRoutes.fiscal.issuer).send(withoutIssueOn)
      expect(again.status).toBe(OK)
      expect((again.body as { data: { issueOn: string } }).data.issueOn).toBe(FiscalIssueOn.SHIPPED)
      // Said again, it changes; a new issuer that never said it starts at delivered
      const back = await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)
      expect((back.body as { data: { issueOn: string } }).data.issueOn).toBe(
        FiscalIssueOn.DELIVERED
      )
      await owner.fiscalIssuer.deleteMany({ where: { organizationId: ctx.orgB.id } })
      try {
        const first = await api(app, ctx.adminB, ctx.storeB)
          .put(ApiRoutes.fiscal.issuer)
          .send(withoutIssueOn)
        expect((first.body as { data: { issueOn: string } }).data.issueOn).toBe(
          FiscalIssueOn.DELIVERED
        )
      } finally {
        await owner.fiscalIssuer.deleteMany({ where: { organizationId: ctx.orgB.id } })
      }
    })

    it('keeps the registration, the activity and the establishment code when a change does not name them, and clears them with null', async () => {
      const codes = { registrationId: 'NRC-1', activityCode: '4711', establishmentCode: 'M001' }
      const set = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, ...codes })
      expect(set.status).toBe(OK)
      const read = async (): Promise<Record<string, unknown>> =>
        ((await asAdminA().get(ApiRoutes.fiscal.issuer)).body as { data: Record<string, unknown> })
          .data
      expect(await read()).toMatchObject(codes)
      // A change that names none of them leaves all three
      const without = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, legalName: 'Isolation Issuer 2' })
      expect(without.status).toBe(OK)
      expect(await read()).toMatchObject({ ...codes, legalName: 'Isolation Issuer 2' })
      // Null clears one and leaves the others
      const cleared = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, activityCode: null })
      expect(cleared.status).toBe(OK)
      expect(await read()).toMatchObject({
        registrationId: 'NRC-1',
        activityCode: null,
        establishmentCode: 'M001'
      })
      await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)

      // A first issuer that does not name them has none
      await owner.fiscalIssuer.deleteMany({ where: { organizationId: ctx.orgB.id } })
      try {
        const first = await api(app, ctx.adminB, ctx.storeB)
          .put(ApiRoutes.fiscal.issuer)
          .send(ISSUER)
        expect(first.status).toBe(OK)
        expect(first.body).toMatchObject({
          data: { registrationId: null, activityCode: null, establishmentCode: null }
        })
      } finally {
        await owner.fiscalIssuer.deleteMany({ where: { organizationId: ctx.orgB.id } })
      }
    })

    it('moves the correlative forward only: a number is never used twice', async () => {
      const forward = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, nextSequence: 5000 })
      expect(forward.status).toBe(OK)
      expect((forward.body as { data: { nextSequence: number } }).data.nextSequence).toBe(5000)
      const back = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, nextSequence: 10 })
      expect(back.status).toBe(BAD_REQUEST)
      expect((back.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_ISSUER_INVALID
      )
      // Left out, it keeps the stored one
      const kept = await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)
      expect(
        (kept.body as { data: { nextSequence: number } }).data.nextSequence
      ).toBeGreaterThanOrEqual(5000)
    })

    it('asks for new credentials when the environment or the provider changes: a sandbox key is never kept as the key of production', async () => {
      expect((await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)).status).toBe(OK)
      // Sent with no credentials (undefined is left out of the JSON)
      const withoutCredentials = { ...ISSUER, credentials: undefined }
      const changed = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...withoutCredentials, environment: FiscalEnvironment.PRODUCTION })
      expect(changed.status).toBe(BAD_REQUEST)
      expect((changed.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_ISSUER_INVALID
      )
      // The same environment and provider keep the stored credentials
      expect((await asAdminA().put(ApiRoutes.fiscal.issuer).send(withoutCredentials)).status).toBe(
        OK
      )
    })

    it('does not wipe the stored credentials when they are sent empty', async () => {
      expect((await asAdminA().put(ApiRoutes.fiscal.issuer).send(ISSUER)).status).toBe(OK)
      const empty = await asAdminA()
        .put(ApiRoutes.fiscal.issuer)
        .send({ ...ISSUER, credentials: {} })
      expect(empty.status).toBe(OK)
      expect((empty.body as { data: { credentialsSet: boolean } }).data.credentialsSet).toBe(true)
    })

    it('does not touch another organization: its issuer is its own', async () => {
      const other = await api(app, ctx.adminB, ctx.storeB).get(ApiRoutes.fiscal.issuer)
      expect(other.status).toBe(OK)
      expect((other.body as { data: unknown }).data).toBeNull()
    })
  })

  describe('a sale makes its document', () => {
    it('queues one document per sale with the order amounts and a correlative, and a repeated event makes no second one', async () => {
      const first = await sale()
      // The job carries the ids only (never an amount or the receiver) and its id is the document and its submission
      const queued = jobs().filter(job => job.name === JobNames.SUBMIT_FISCAL_DOCUMENT)
      const job = queued.find(
        entry => entry.opts?.jobId === submitFiscalDocumentJobId(first.documentId, 1)
      )
      expect(job?.data).toEqual({ organizationId: ctx.orgA.id, documentId: first.documentId })
      const document = await owner.fiscalDocument.findUniqueOrThrow({
        where: { id: first.documentId }
      })
      expect(document.status).toBe(FiscalDocumentStatus.QUEUED)
      // The suite runs with the switch ON: the receiver is written bound to its document (the readers of the evidence, the lot, the report of a
      // contingency and the annex are covered by the suites that read what the services wrote)
      expect(isBoundSealed(document.receiverEncrypted)).toBe(true)
      expect([document.totalCents, document.taxCents]).toEqual([2825, 325])
      expect(document.receiverEncrypted.length).toBeGreaterThan(0)

      const second = await sale()
      const other = await owner.fiscalDocument.findUniqueOrThrow({
        where: { id: second.documentId }
      })
      expect(other.sequenceNumber).toBe(document.sequenceNumber + 1)

      // The same sale again: the unique index of the order, no second document
      const order = await owner.order.findUniqueOrThrow({ where: { id: first.orderId } })
      await emitter.emitAsync(Events.ORDER_STATUS_CHANGED, {
        storeId: order.storeId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        actor: { type: 'system', id: null },
        from: OrderStatus.SHIPPED,
        to: OrderStatus.DELIVERED,
        notifyCustomer: false
      })
      expect(await owner.fiscalDocument.count({ where: { orderId: first.orderId } })).toBe(1)
    })

    it('makes the document when the issuer says so: at shipped, or at delivered when the order never had a shipped event', async () => {
      const emit = async (orderId: string, orderNumber: string, to: OrderStatus): Promise<void> => {
        await emitter.emitAsync(Events.ORDER_STATUS_CHANGED, {
          storeId: ctx.storeA.id,
          orderId,
          orderNumber,
          actor: { type: 'system', id: null },
          from: OrderStatus.CONFIRMED,
          to,
          notifyCustomer: false
        })
      }
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { issueOn: FiscalIssueOn.SHIPPED }
      })
      try {
        const shipped = await deliveredOrder()
        await emit(shipped.id, shipped.orderNumber, OrderStatus.SHIPPED)
        expect(await owner.fiscalDocument.count({ where: { orderId: shipped.id } })).toBe(1)
        // The same order delivered later: still one document
        await emit(shipped.id, shipped.orderNumber, OrderStatus.DELIVERED)
        expect(await owner.fiscalDocument.count({ where: { orderId: shipped.id } })).toBe(1)
        // An order that went straight to delivered is not left without its document
        const straight = await deliveredOrder()
        await emit(straight.id, straight.orderNumber, OrderStatus.DELIVERED)
        expect(await owner.fiscalDocument.count({ where: { orderId: straight.id } })).toBe(1)
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { issueOn: FiscalIssueOn.DELIVERED }
        })
      }
    })

    it('makes nothing when the organization has no issuer', async () => {
      const made = await createOrder(owner, { storeId: ctx.storeB.id })
      await emitter.emitAsync(Events.ORDER_STATUS_CHANGED, {
        storeId: ctx.storeB.id,
        orderId: made.id,
        orderNumber: 'X',
        actor: { type: 'system', id: null },
        from: OrderStatus.SHIPPED,
        to: OrderStatus.DELIVERED,
        notifyCustomer: false
      })
      expect(await owner.fiscalDocument.count({ where: { orderId: made.id } })).toBe(0)
    })
  })

  // HC-006: an order made before the tax snapshot has no tax to put in a document: the credit note, the legal books and the entry of the
  // sale refuse it (TAX_MISSING), so the sale document is not made either, with a tax of 0
  describe('an order with no tax snapshot', () => {
    it('makes no document, takes no number and leaves the order untouched, and makes it once the snapshot is complete', async () => {
      const first = await deliveredOrder()
      const gaps: ((orderId: string) => Promise<unknown>)[] = [
        // The database holds the two columns of the order null together (`orders_tax_snapshot_check`)
        orderId =>
          owner.order.update({
            where: { id: orderId },
            data: { taxCents: null, pricesIncludeTax: null }
          }),
        // The three columns of a line go null together (`order_items_tax_snapshot_check`)
        orderId =>
          owner.orderItem.updateMany({
            where: { orderId },
            data: { taxTreatment: null, taxRateBps: null, taxCents: null }
          })
      ]
      for (const makeGap of gaps) {
        const order = await deliveredOrder()
        await makeGap(order.id)
        const before = await owner.fiscalDocument.count({ where: { organizationId: ctx.orgA.id } })

        const made = await documents.createForOrder(ctx.orgA.id, order.id, FiscalIssueOn.DELIVERED)

        expect(made).toBeNull()
        expect(await owner.fiscalDocument.count({ where: { orderId: order.id } })).toBe(0)
        expect(await owner.fiscalDocument.count({ where: { organizationId: ctx.orgA.id } })).toBe(
          before
        )
      }
      // The control: an order with its snapshot makes its document
      expect(
        await documents.createForOrder(ctx.orgA.id, first.id, FiscalIssueOn.DELIVERED)
      ).not.toBeNull()
    })
  })

  describe('the detail and the period of a document (Step 4B.7b-4)', () => {
    it('reads the lines, the tax by rate and the issuer as they were sealed, and nothing else', async () => {
      const { documentId } = await sale()
      // The issuer changes after the document was made: the detail still shows the one it was made with
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: {
          issuerSnapshot: {
            legalName: 'Sealed Issuer',
            taxId: 'SEALED-TAX-ID',
            address: { line1: 'Calle 9', city: 'Ciudad', nested: { x: 1 } },
            environment: 'sandbox',
            credentials: { signingKey: SECRET }
          },
          linesSnapshot: {
            lines: [
              {
                description: 'Widget',
                quantity: 2,
                unitPriceCents: 1130,
                taxRateBps: 1300,
                taxCents: 260,
                totalCents: 2260,
                providerData: 'raw'
              }
            ],
            shippingCents: 565,
            shippingTaxCents: 65,
            discountCents: 0,
            pricesIncludeTax: true,
            orderNumber: 'ORD-DETAIL'
          }
        }
      })
      const got = await asAdminA().get(ApiRoutes.fiscal.documents.byId(documentId))
      expect(got.status).toBe(OK)
      expect((got.body as { data: { detail: unknown } }).data.detail).toEqual({
        orderNumber: 'ORD-DETAIL',
        pricesIncludeTax: true,
        lines: [
          {
            description: 'Widget',
            quantity: 2,
            unitPriceCents: 1130,
            taxRateBps: 1300,
            taxCents: 260,
            totalCents: 2260
          }
        ],
        shippingCents: 565,
        shippingTaxCents: 65,
        discountCents: 0,
        taxBreakdown: [{ taxRateBps: 1300, baseCents: 2000, taxCents: 260 }],
        consistent: true,
        issuer: {
          legalName: 'Sealed Issuer',
          taxId: 'SEALED-TAX-ID',
          registrationId: null,
          address: { line1: 'Calle 9', city: 'Ciudad' },
          activityCode: null,
          establishmentCode: null,
          environment: 'sandbox'
        }
      })
      // No credential and no raw field anywhere in the answer
      const text = JSON.stringify(got.body)
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain('providerData')
      expect(text).not.toContain('receiverEncrypted')
    })

    it('does not show the detail of another organization: it is a not found', async () => {
      const { documentId } = await sale()
      const other = await api(app, ctx.adminB, ctx.storeB).get(
        ApiRoutes.fiscal.documents.byId(documentId)
      )
      expect(other.status).toBe(NOT_FOUND)
    })

    it('answers the list light, without the detail', async () => {
      const { documentId } = await sale()
      const list = await asAdminA().get(ApiRoutes.fiscal.documents.list)
      const rows = (list.body as { data: { id: string }[] }).data
      const found = rows.find(row => row.id === documentId)
      expect(found).toBeDefined()
      expect(found).not.toHaveProperty('detail')
    })

    it('filters the list by the period of creation, both ends included, and refuses a bad range', async () => {
      const early = await sale()
      const late = await sale()
      const instants = {
        early: new Date('2020-03-10T12:00:00.000Z'),
        late: new Date('2020-05-10T12:00:00.000Z')
      }
      await owner.fiscalDocument.update({
        where: { id: early.documentId },
        data: { createdAt: instants.early }
      })
      await owner.fiscalDocument.update({
        where: { id: late.documentId },
        data: { createdAt: instants.late }
      })
      const ids = async (query: string): Promise<string[]> => {
        const answer = await asAdminA().get(`${ApiRoutes.fiscal.documents.list}?${query}`)
        expect(answer.status).toBe(OK)
        return (answer.body as { data: { id: string }[] }).data.map(row => row.id)
      }
      const march = await ids('from=2020-03-01T00:00:00.000Z&to=2020-03-31T23:59:59.999Z')
      expect(march).toEqual([early.documentId])
      const exact = await ids(
        `from=${instants.early.toISOString()}&to=${instants.late.toISOString()}`
      )
      expect(exact).toEqual(expect.arrayContaining([early.documentId, late.documentId]))
      const onlyTo = await ids('to=2020-04-01T00:00:00.000Z')
      expect(onlyTo).toContain(early.documentId)
      expect(onlyTo).not.toContain(late.documentId)
      const onlyFrom = await ids('from=2020-04-01T00:00:00.000Z')
      expect(onlyFrom).toContain(late.documentId)
      expect(onlyFrom).not.toContain(early.documentId)

      for (const bad of [
        'from=2020-05-01T00:00:00.000Z&to=2020-04-01T00:00:00.000Z',
        'from=yesterday',
        'to=2020-13-45T00:00:00.000Z'
      ]) {
        const refused = await asAdminA().get(`${ApiRoutes.fiscal.documents.list}?${bad}`)
        expect(refused.status).toBe(BAD_REQUEST)
      }
    })

    it('keeps the period inside the organization: another one sees none of these documents', async () => {
      const { documentId } = await sale()
      const answer = await api(app, ctx.adminB, ctx.storeB).get(
        `${ApiRoutes.fiscal.documents.list}?from=2000-01-01T00:00:00.000Z`
      )
      expect(answer.status).toBe(OK)
      expect((answer.body as { data: { id: string }[] }).data.map(row => row.id)).not.toContain(
        documentId
      )
    })
  })

  describe('the lifecycle against the simulator', () => {
    it('accepts a document and keeps it as the evidence, and a repeated job does nothing', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(row.externalNumber).toMatch(/^SIM-/)
      expect(row.issuedAt).not.toBeNull()
      expect(row.builtPayloadEncrypted).not.toBeNull()
      await documents.submit(ctx.orgA.id, documentId)
      const again = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(again.attempts).toBe(row.attempts)
      expect(again.externalNumber).toBe(row.externalNumber)
    })

    it('keeps the document the provider built sealed: the receiver inside it is not readable in the database', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '0614-010101-101-1', name: 'Ana Receiver' })
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      const sealed = Buffer.from(row.builtPayloadEncrypted ?? [])
      expect(sealed.length).toBeGreaterThan(0)
      expect(sealed.includes(Buffer.from('0614-010101-101-1'))).toBe(false)
      expect(sealed.includes(Buffer.from('Ana Receiver'))).toBe(false)
    })

    it('is immutable once accepted: the service refuses first and the database is the floor', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const refused = await patchReceiver(documentId, { name: 'Changed' })
      expect(refused.status).toBe(CONFLICT)
      expect((refused.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_DOCUMENT_IMMUTABLE
      )
      const retry = await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))
      expect(retry.status).toBe(CONFLICT)

      await expect(
        owner.fiscalDocument.update({ where: { id: documentId }, data: { totalCents: 1 } })
      ).rejects.toThrow(/immutable/)
      await expect(owner.fiscalDocument.delete({ where: { id: documentId } })).rejects.toThrow(
        /never deleted/
      )
    })

    it('rejects, raises the event, and goes back to the queue once a person fixes the receiver', async () => {
      const seen: FiscalDocumentRejectedPayload[] = []
      const listener = (payload: FiscalDocumentRejectedPayload): void => {
        seen.push(payload)
      }
      emitter.on(Events.FISCAL_DOCUMENT_REJECTED, listener)
      try {
        const { documentId, orderId } = await sale()
        const fix = await patchReceiver(documentId, { taxId: SimulatorRules.REJECT, name: 'Ana' })
        expect(fix.status).toBe(OK)
        await documents.submit(ctx.orgA.id, documentId)
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(row.status).toBe(FiscalDocumentStatus.REJECTED)
        expect(row.rejectionReason).toBe(SimulatorRules.REJECT_REASON)
        expect(seen).toEqual([
          expect.objectContaining({ documentId, orderId, reason: SimulatorRules.REJECT_REASON })
        ])

        const fixed = await patchReceiver(documentId, { taxId: null })
        expect(fixed.status).toBe(OK)
        const retry = await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))
        expect(retry.status).toBe(OK)
        expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.QUEUED)
        await documents.submit(ctx.orgA.id, documentId)
        expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
      } finally {
        emitter.off(Events.FISCAL_DOCUMENT_REJECTED, listener)
      }
    })

    describe('the window to send a refused document again (D14)', () => {
      const HOUR_MS = 60 * 60 * 1000

      const refused = async (): Promise<string> => {
        const { documentId } = await sale()
        expect(
          (await patchReceiver(documentId, { taxId: SimulatorRules.REJECT, name: 'Ana' })).status
        ).toBe(OK)
        await documents.submit(ctx.orgA.id, documentId)
        return documentId
      }

      it('keeps the moment the authority refused it', async () => {
        const documentId = await refused()
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(row.status).toBe(FiscalDocumentStatus.REJECTED)
        expect(row.rejectedAt).not.toBeNull()
        expect(row.rejectionWarnedAt).toBeNull()
      })

      it('tells the person once when the window is closing, not before, and again for a new refusal', async () => {
        const seen: FiscalRetransmitDeadlinePayload[] = []
        const listener = (payload: FiscalRetransmitDeadlinePayload): void => {
          seen.push(payload)
        }
        emitter.on(Events.FISCAL_RETRANSMIT_DEADLINE, listener)
        try {
          const documentId = await refused()
          const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
          const rejectedAt = row.rejectedAt as Date
          const at = (hours: number): Date => new Date(rejectedAt.getTime() + hours * HOUR_MS)

          // Other tests of the suite leave refused documents in the same organization: what counts is this document's own notices
          const mine = (): FiscalRetransmitDeadlinePayload[] =>
            seen.filter(payload => payload.documentId === documentId)

          await documents.warnRejectionDeadlines(ctx.orgA.id, at(11))
          expect(mine()).toEqual([])

          await documents.warnRejectionDeadlines(ctx.orgA.id, at(13))
          expect(mine()).toEqual([expect.objectContaining({ documentId, expired: false })])
          // Once for each refusal: the daily check asking again says nothing, not even after the window is over
          await documents.warnRejectionDeadlines(ctx.orgA.id, at(14))
          await documents.warnRejectionDeadlines(ctx.orgA.id, at(30))
          expect(mine()).toHaveLength(1)
        } finally {
          emitter.off(Events.FISCAL_RETRANSMIT_DEADLINE, listener)
        }
      })

      it('tells the person of a window that is already over, and clears the window when the document is queued again', async () => {
        const documentId = await refused()
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        const over = new Date((row.rejectedAt as Date).getTime() + 25 * HOUR_MS)
        // Other refused documents of the organization may be told too: this one's own mark is what counts
        expect(await documents.warnRejectionDeadlines(ctx.orgA.id, over)).toBeGreaterThanOrEqual(1)
        expect(
          (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } }))
            .rejectionWarnedAt
        ).not.toBeNull()

        expect((await patchReceiver(documentId, { taxId: null })).status).toBe(OK)
        expect((await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(
          OK
        )
        const queued = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(queued.status).toBe(FiscalDocumentStatus.QUEUED)
        expect(queued.rejectedAt).toBeNull()
        expect(queued.rejectionWarnedAt).toBeNull()
        // The retransmission is the same document: the same generation code, whatever the number of submissions
        expect(queued.submission).toBeGreaterThan(1)
        expect(fiscalDocumentUuid(ctx.orgA.id, documentId)).toBe(
          fiscalDocumentUuid(ctx.orgA.id, queued.id)
        )
        await documents.submit(ctx.orgA.id, documentId)
        const accepted = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(accepted.status).toBe(FiscalDocumentStatus.ACCEPTED)
        expect(accepted.rejectedAt).toBeNull()
      })

      it('never tells the person of another organization', async () => {
        const documentId = await refused()
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        const over = new Date((row.rejectedAt as Date).getTime() + 25 * HOUR_MS)
        expect(await documents.warnRejectionDeadlines(ctx.orgB.id, over)).toBe(0)
        expect(
          (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } }))
            .rejectionWarnedAt
        ).toBeNull()
      })
    })

    describe('a change of the receiver that carries some fields', () => {
      const FULL = {
        name: 'Ana Pérez',
        taxId: '0614-010101-101-1',
        registrationId: '123456-7',
        email: 'ana@example.com',
        phone: '70000000',
        address: { line1: 'Calle 1', city: 'San Salvador' }
      }
      const storedReceiver = async (documentId: string): Promise<Record<string, unknown>> => {
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        return app
          .get(CredentialCipher)
          .open(row.receiverEncrypted, fiscalDocumentReceiverAad(row.organizationId, row.id))
      }

      const changes: Array<[string, Record<string, unknown>]> = [
        ['name', { name: 'Ana María' }],
        ['tax id', { taxId: '0614-020202-202-2' }],
        ['registration id', { registrationId: '765432-1' }],
        ['email', { email: 'otra@example.com' }],
        ['phone', { phone: '71111111' }],
        ['address', { address: { line1: 'Calle 2', city: 'Santa Ana' } }]
      ]

      it.each(changes)('keeps every field it does not carry: the %s', async (_label, change) => {
        const { documentId } = await sale()
        expect((await patchReceiver(documentId, FULL)).status).toBe(OK)
        expect((await patchReceiver(documentId, change)).status).toBe(OK)
        const kept = await storedReceiver(documentId)
        expect(kept).toMatchObject({ ...FULL, ...change })
      })

      it('refuses with its reason, and drops nothing, when the stored receiver cannot be read and the change is partial', async () => {
        const { documentId } = await sale()
        expect((await patchReceiver(documentId, FULL)).status).toBe(OK)
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        const damaged = Buffer.from(row.receiverEncrypted)
        damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1)
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { receiverEncrypted: new Uint8Array(damaged) }
        })
        const refused = await patchReceiver(documentId, { name: 'Solo Nombre' })
        expect(refused.status).toBe(409)
        expect(
          (refused.body as { error: { metadata?: { reason?: string } } }).error.metadata?.reason
        ).toBe(FiscalConflictReasons.RECEIVER_UNREADABLE)
        const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(Buffer.from(after.receiverEncrypted).equals(damaged)).toBe(true)
        // Writing the whole receiver again repairs it
        const repaired = await patchReceiver(documentId, FULL)
        expect(repaired.status).toBe(OK)
        expect(await storedReceiver(documentId)).toMatchObject(FULL)
      })
    })

    it('rejects a document whose receiver lacks what its type needs', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: null })
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.REJECTED)
      expect(row.rejectionReason).toBe(FiscalRejectionReasons.RECEIVER_INCOMPLETE)
    })

    it('keeps the document queued while the authority is down and accepts it on a later attempt', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: `${SimulatorRules.UNAVAILABLE}-1`, name: 'Ana' })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.QUEUED)
      await documents.submit(ctx.orgA.id, documentId)
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('asks before it sends again when an answer was lost: one document, not two', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: SimulatorRules.LOST, name: 'Ana' })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      // The key of the submission: the organization, the document and the submission it belongs to
      expect(row.externalNumber).toBe(`SIM-${ctx.orgA.id}:${documentId}:1`)
    })

    it('makes a corrected document a new submission, with a new key and a new job, after the authority refused it', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: SimulatorRules.REJECT, name: 'Ana' })
      await documents.submit(ctx.orgA.id, documentId)
      const refused = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect([refused.submission, refused.attempts]).toEqual([2, 0])
      await patchReceiver(documentId, { taxId: null })
      expect((await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(OK)
      expect(jobs().some(job => job.opts?.jobId === submitFiscalDocumentJobId(documentId, 2))).toBe(
        true
      )
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(row.externalNumber).toBe(`SIM-${ctx.orgA.id}:${documentId}:2`)
    })

    it('keeps the key when core refused the document before the provider was reached', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: null })
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.submission).toBe(1)
    })

    it('refuses to build a sale whose parts do not add up to its total: the provider never sees it', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { linesSnapshot: { ...(row.linesSnapshot as object), discountCents: 1 } }
      })
      await documents.submit(ctx.orgA.id, documentId)
      const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(after.status).toBe(FiscalDocumentStatus.REJECTED)
      expect(after.rejectionReason).toBe(FiscalRejectionReasons.SALE_INCONSISTENT)
      expect(after.builtPayloadEncrypted).toBeNull()
    })

    it('does not queue again a refused sale whose order has no tax snapshot: the retry answers a conflict and the document is as it was (HC-006)', async () => {
      const { documentId, orderId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { linesSnapshot: { ...(row.linesSnapshot as object), discountCents: 1 } }
      })
      await documents.submit(ctx.orgA.id, documentId)
      await owner.order.update({
        where: { id: orderId },
        data: { taxCents: null, pricesIncludeTax: null }
      })

      const retry = await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))

      expect(retry.status).toBe(CONFLICT)
      expect(
        (retry.body as { error: { metadata?: { reason?: string } } }).error.metadata?.reason
      ).toBe(FiscalConflictReasons.TAX_SNAPSHOT_MISSING)
      const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(after.status).toBe(FiscalDocumentStatus.REJECTED)
      expect(after.rejectionReason).toBe(FiscalRejectionReasons.SALE_INCONSISTENT)
    })

    it('refuses a sale whose tax is more than its lines and its shipping can carry, as the entry of the sale does', async () => {
      // No shipping and $0.50 of tax more than the lines carry: the difference is not the tax of a shipping fee that is not there
      const { documentId } = await sale({ shippingCents: 0, totalCents: 2260, taxCents: 310 })
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      await documents.submit(ctx.orgA.id, documentId)
      const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(after.status).toBe(FiscalDocumentStatus.REJECTED)
      expect(after.rejectionReason).toBe(FiscalRejectionReasons.SALE_INCONSISTENT)
      expect(after.builtPayloadEncrypted).toBeNull()
    })

    it('treats a provider that throws before it returns a promise as one that did not answer', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const spy = jest.spyOn(provider, 'submit').mockImplementation(() => {
        throw new Error('boom with 12345-6')
      })
      try {
        await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      } finally {
        spy.mockRestore()
      }
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.QUEUED)
    })

    it('cuts the reason of a provider and keeps no more of its response than the limit', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const spy = jest.spyOn(provider, 'submit').mockResolvedValue({
        outcome: 'rejected' as never,
        reason: 'x'.repeat(FiscalLimits.REASON_MAX_LENGTH * 3),
        response: { body: 'y'.repeat(FiscalLimits.RESPONSE_MAX_CHARS * 2) }
      })
      try {
        await documents.submit(ctx.orgA.id, documentId)
      } finally {
        spy.mockRestore()
      }
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.rejectionReason).toHaveLength(FiscalLimits.REASON_MAX_LENGTH)
      expect(row.response).toEqual({ truncated: true })
    })

    it('answers that the provider did not answer when the invalidation throws', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const spy = jest.spyOn(provider, 'void').mockImplementation(() => {
        throw new Error('boom')
      })
      try {
        const answer = await asAdminA()
          .post(ApiRoutes.fiscal.documents.void(documentId))
          .send({ reason: 'wrong customer' })
        expect(answer.status).toBe(CONFLICT)
        expect((answer.body as { error: { code: string } }).error.code).toBe(
          ErrorCodes.FISCAL_PROVIDER_UNAVAILABLE
        )
      } finally {
        spy.mockRestore()
      }
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('refuses to use an issuer that changed after the document was made, and remakes it on a retry', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { environment: FiscalEnvironment.PRODUCTION }
      })
      try {
        await documents.submit(ctx.orgA.id, documentId)
        const refused = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(refused.status).toBe(FiscalDocumentStatus.REJECTED)
        expect(refused.rejectionReason).toBe(FiscalRejectionReasons.ISSUER_CHANGED)
        expect(refused.environment).toBe(FiscalEnvironment.SANDBOX)
        // Nothing was sent: the claim of the attempt is given back
        expect(refused.attempts).toBe(0)
        // The retry makes it again with the issuer as it is now
        expect((await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(
          OK
        )
        const remade = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(remade.environment).toBe(FiscalEnvironment.PRODUCTION)
        await documents.submit(ctx.orgA.id, documentId)
        expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { environment: FiscalEnvironment.SANDBOX }
        })
      }
    })

    it('refuses to sign in the name of an issuer whose identity changed after the document was made', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { taxId: 'ANOTHER-TAX-ID' }
      })
      try {
        await documents.submit(ctx.orgA.id, documentId)
        const refused = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(refused.status).toBe(FiscalDocumentStatus.REJECTED)
        expect(refused.rejectionReason).toBe(FiscalRejectionReasons.ISSUER_CHANGED)
        expect(refused.builtPayloadEncrypted).toBeNull()
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { taxId: ISSUER.taxId }
        })
      }
    })

    it('builds every attempt with the time the document was made, and keeps that time as its issue date', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: SimulatorRules.LOST, name: 'Ana' })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      await documents.submit(ctx.orgA.id, documentId)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(row.issuedAt?.toISOString()).toBe(row.createdAt.toISOString())
    })

    it('keeps what the authority answered to the invalidation as its own evidence', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const voided = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'wrong customer' })
      expect(voided.status).toBe(OK)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.voidResponse).toEqual({ voided: true })
      // The response to the acceptance is the one that was kept when it was accepted
      expect(row.response).toEqual({ accepted: true })
    })

    it('stores a reason and an external number the database would refuse, cleaned, and a blank reason as a code', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const first = await sale()
      await patchReceiver(first.documentId, { taxId: '12345-6', name: 'Ana' })
      const reject = jest
        .spyOn(provider, 'submit')
        .mockResolvedValue({ outcome: 'rejected' as never, reason: 'bad\u0000id' })
      try {
        await documents.submit(ctx.orgA.id, first.documentId)
      } finally {
        reject.mockRestore()
      }
      expect(
        (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: first.documentId } }))
          .rejectionReason
      ).toBe('badid')

      const second = await sale()
      await patchReceiver(second.documentId, { taxId: '12345-6', name: 'Ana' })
      const blank = jest
        .spyOn(provider, 'submit')
        .mockResolvedValue({ outcome: 'rejected' as never, reason: '  ' })
      try {
        await documents.submit(ctx.orgA.id, second.documentId)
      } finally {
        blank.mockRestore()
      }
      expect(
        (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: second.documentId } }))
          .rejectionReason
      ).toBe(FiscalRejectionReasons.PROVIDER_UNAVAILABLE)

      const third = await sale()
      await patchReceiver(third.documentId, { taxId: '12345-6', name: 'Ana' })
      const accept = jest.spyOn(provider, 'submit').mockResolvedValue({
        outcome: 'accepted' as never,
        externalNumber: 'EXT\u0000-9',
        providerData: { ['k\u0000ey']: 'v' }
      })
      try {
        await documents.submit(ctx.orgA.id, third.documentId)
      } finally {
        accept.mockRestore()
      }
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: third.documentId } })
      expect([row.status, row.externalNumber, row.providerData]).toEqual([
        FiscalDocumentStatus.ACCEPTED,
        'EXT-9',
        { key: 'v' }
      ])
    })

    it('does not keep as an acceptance an answer with no number', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const spy = jest.spyOn(provider, 'submit').mockResolvedValue({ outcome: 'accepted' as never })
      try {
        await documents.submit(ctx.orgA.id, documentId)
      } finally {
        spy.mockRestore()
      }
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect([row.status, row.rejectionReason, row.externalNumber]).toEqual([
        FiscalDocumentStatus.REJECTED,
        FiscalRejectionReasons.PROVIDER_ANSWER_INVALID,
        null
      ])
    })

    it('reads the sale again from the order when a retry follows a sale that did not add up', async () => {
      const { documentId, orderId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      // A snapshot that is wrong: the order is right
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { linesSnapshot: { ...(row.linesSnapshot as object), discountCents: 1 } }
      })
      await documents.submit(ctx.orgA.id, documentId)
      expect(
        (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } }))
          .rejectionReason
      ).toBe(FiscalRejectionReasons.SALE_INCONSISTENT)
      expect((await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(OK)
      await documents.submit(ctx.orgA.id, documentId)
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(orderId).toBeDefined()
    })

    it('does not move a document that may be at the authority to another issuer', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: SimulatorRules.LOST, name: 'Ana' })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { taxId: 'ANOTHER-TAX-ID' }
      })
      try {
        await documents.submit(ctx.orgA.id, documentId)
        expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.REJECTED)
        const retry = await asAdminA().post(ApiRoutes.fiscal.documents.retry(documentId))
        expect(retry.status).toBe(CONFLICT)
        expect((retry.body as { error: { code: string } }).error.code).toBe(
          ErrorCodes.FISCAL_PROVIDER_UNAVAILABLE
        )
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { taxId: ISSUER.taxId }
        })
      }
    })

    it('does not invalidate with an issuer that is not the one that accepted the document', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { environment: FiscalEnvironment.PRODUCTION }
      })
      try {
        const answer = await asAdminA()
          .post(ApiRoutes.fiscal.documents.void(documentId))
          .send({ reason: 'wrong customer' })
        expect(answer.status).toBe(CONFLICT)
        expect((answer.body as { error: { code: string } }).error.code).toBe(
          ErrorCodes.FISCAL_PROVIDER_UNAVAILABLE
        )
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { environment: FiscalEnvironment.SANDBOX }
        })
      }
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('waits for an attempt that is alive and takes over one whose worker died', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { status: FiscalDocumentStatus.SUBMITTED, attempts: 1 }
      })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/another attempt/)
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.SUBMITTED)
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { updatedAt: new Date(Date.now() - FiscalLimits.CLAIM_LEASE_MS - 1000) }
      })
      await documents.submit(ctx.orgA.id, documentId)
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('puts the document back in the queue when the consultation of a lost answer gets no answer', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: SimulatorRules.LOST, name: 'Ana' })
      await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
      const submit = jest.spyOn(provider, 'submit')
      const spy = jest.spyOn(provider, 'consult').mockImplementation(() => {
        throw new Error('timeout')
      })
      try {
        await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/consultation/)
        // Not "never received": nothing was sent again
        expect(submit).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
        submit.mockRestore()
      }
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.QUEUED)
    })

    it('keeps the acceptance of the authority even when part of what the provider returned cannot be stored', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '12345-6', name: 'Ana' })
      const cycle: Record<string, unknown> = {}
      cycle['self'] = cycle
      const spy = jest.spyOn(provider, 'submit').mockResolvedValue({
        outcome: 'accepted' as never,
        externalNumber: 'EXT-1',
        providerData: cycle,
        response: { note: 'has a nul \u0000 inside' }
      })
      try {
        await documents.submit(ctx.orgA.id, documentId)
      } finally {
        spy.mockRestore()
      }
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(row.externalNumber).toBe('EXT-1')
      expect(row.providerData).toEqual({ unreadable: true })
      expect(row.response).toEqual({ note: 'has a nul  inside' })
    })

    it('voids an accepted document with a reason, audited, and never twice', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const noReason = await asAdminA().post(ApiRoutes.fiscal.documents.void(documentId)).send({})
      expect(noReason.status).toBe(BAD_REQUEST)
      const voided = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'wrong customer' })
      expect(voided.status).toBe(OK)
      expect((voided.body as { data: { status: string } }).data.status).toBe(
        FiscalDocumentStatus.VOIDED
      )
      const again = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'again' })
      expect(again.status).toBe(CONFLICT)
      await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_DOCUMENT_VOIDED,
        userId: ctx.adminA.id
      })
      const queued = await sale()
      const early = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(queued.documentId))
        .send({ reason: 'not accepted yet' })
      expect(early.status).toBe(CONFLICT)
    })

    // D14b: an invalidation the authority refused is corrected and sent again within 24 hours of the refusal, as a document is
    describe('the window to send again an invalidation the authority refused', () => {
      const HOUR = 60 * 60 * 1000
      const provider = (): NonNullable<ReturnType<FiscalProviderRegistry['find']>> => {
        const found = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
        if (found === undefined) throw new Error('the simulator is registered in test')
        return found
      }
      const accepted = async (): Promise<string> => {
        const { documentId } = await sale()
        await documents.submit(ctx.orgA.id, documentId)
        return documentId
      }
      const refuse = async (documentId: string, byAuthority: boolean) => {
        const spy = jest
          .spyOn(provider(), 'void')
          .mockResolvedValue({ voided: false, reason: '020', byAuthority })
        try {
          return await asAdminA()
            .post(ApiRoutes.fiscal.documents.void(documentId))
            .send({ reason: 'wrong customer' })
        } finally {
          spy.mockRestore()
        }
      }
      const rowOf = (id: string) => owner.fiscalDocument.findUniqueOrThrow({ where: { id } })

      it('starts when the authority refuses it, keeps the document accepted and shows the deadline', async () => {
        const documentId = await accepted()
        expect((await refuse(documentId, true)).status).toBe(CONFLICT)
        const row = await rowOf(documentId)
        expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
        expect(row.voidRejectedAt).not.toBeNull()
        expect(row.voidRejectionWarnedAt).toBeNull()
        expect(row.voidClaimKey).toBeNull()
        const view = await asAdminA().get(ApiRoutes.fiscal.documents.byId(documentId))
        expect((view.body as { data: unknown }).data).toMatchObject({
          voidRejectionDeadline: { state: FiscalRejectionDeadlineState.OPEN }
        })
      })

      it('does not start when the provider stopped before sending anything', async () => {
        const documentId = await accepted()
        expect((await refuse(documentId, false)).status).toBe(CONFLICT)
        expect((await rowOf(documentId)).voidRejectedAt).toBeNull()
      })

      it('tells the person once when it is closing, not before, and again for a new refusal', async () => {
        const seen: FiscalRetransmitDeadlinePayload[] = []
        const listener = (payload: FiscalRetransmitDeadlinePayload): void => {
          seen.push(payload)
        }
        emitter.on(Events.FISCAL_VOID_RETRANSMIT_DEADLINE, listener)
        try {
          const documentId = await accepted()
          await refuse(documentId, true)
          const at = async (hours: number): Promise<Date> =>
            new Date(((await rowOf(documentId)).voidRejectedAt as Date).getTime() + hours * HOUR)
          // Other tests leave windows in the same organization: what counts is this document's own notices
          const mine = (): FiscalRetransmitDeadlinePayload[] =>
            seen.filter(payload => payload.documentId === documentId)

          await documents.warnRejectionDeadlines(ctx.orgA.id, await at(11))
          expect(mine()).toEqual([])
          await documents.warnRejectionDeadlines(ctx.orgA.id, await at(13))
          expect(mine()).toEqual([expect.objectContaining({ documentId, expired: false })])
          await documents.warnRejectionDeadlines(ctx.orgA.id, await at(30))
          expect(mine()).toHaveLength(1)

          // Refused again: a new window, and a new notice
          await refuse(documentId, true)
          expect((await rowOf(documentId)).voidRejectionWarnedAt).toBeNull()
          await documents.warnRejectionDeadlines(ctx.orgA.id, await at(25))
          expect(mine()).toHaveLength(2)
          expect(mine()[1]?.expired).toBe(true)
        } finally {
          emitter.off(Events.FISCAL_VOID_RETRANSMIT_DEADLINE, listener)
        }
      })

      it('ends with the invalidation that is accepted, and never tells another organization', async () => {
        const documentId = await accepted()
        await refuse(documentId, true)
        const over = new Date(
          ((await rowOf(documentId)).voidRejectedAt as Date).getTime() + 25 * HOUR
        )
        expect(await documents.warnRejectionDeadlines(ctx.orgB.id, over)).toBe(0)
        expect((await rowOf(documentId)).voidRejectionWarnedAt).toBeNull()
        const voided = await asAdminA()
          .post(ApiRoutes.fiscal.documents.void(documentId))
          .send({ reason: 'wrong customer' })
        expect(voided.status).toBe(OK)
        const row = await rowOf(documentId)
        expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
        expect([row.voidRejectedAt, row.voidRejectionWarnedAt]).toEqual([null, null])
      })

      it('lets the database change only the window and the claim of an accepted document', async () => {
        const documentId = await accepted()
        await expect(
          owner.fiscalDocument.update({
            where: { id: documentId },
            data: { voidRejectedAt: new Date(), voidRejectionWarnedAt: new Date() }
          })
        ).resolves.toBeDefined()
        await expect(
          owner.fiscalDocument.update({ where: { id: documentId }, data: { totalCents: 1 } })
        ).rejects.toThrow(/immutable/)
        // A refused invalidation of a document that is not accepted has no meaning
        const queued = await sale()
        await expect(
          owner.fiscalDocument.update({
            where: { id: queued.documentId },
            data: { voidRejectedAt: new Date() }
          })
        ).rejects.toThrow()
      })
    })

    // D14c: the event a person corrects and sends again carries the code and the moment it had (Normativa DTE v2.0, apartado 10)
    describe('the code and the moment of an invalidation event that is sent again', () => {
      const HOUR = 60 * 60 * 1000
      type Seen = { code: string; at: string; keyReason: string }
      const provider = (): NonNullable<ReturnType<FiscalProviderRegistry['find']>> => {
        const found = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
        if (found === undefined) throw new Error('the simulator is registered in test')
        return found
      }
      const accepted = async (): Promise<string> => {
        const { documentId } = await sale()
        await documents.submit(ctx.orgA.id, documentId)
        return documentId
      }
      const rowOf = (id: string) => owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      // One attempt of the person: the provider answers `answer` and the event it was given is returned (and what the row held while it ran)
      const attempt = async (
        documentId: string,
        reason: string,
        answer: { voided: boolean; byAuthority?: boolean; eventCodeRefused?: boolean }
      ): Promise<{
        seen: Seen
        held: { code: string | null; at: Date | null }
        status: number
      }> => {
        let seen: Seen | undefined
        let held: { code: string | null; at: Date | null } = { code: null, at: null }
        const spy = jest
          .spyOn(provider(), 'void')
          .mockImplementation(async (_doc, why, context) => {
            const row = await rowOf(documentId)
            held = { code: row.voidEventCode, at: row.voidEventAt }
            seen = {
              code: context.voidEvent?.code ?? '',
              at: context.voidEvent?.at ?? '',
              keyReason: why
            }
            return { reason: '020', ...answer }
          })
        try {
          const res = await asAdminA()
            .post(ApiRoutes.fiscal.documents.void(documentId))
            .send({ reason })
          if (seen === undefined) throw new Error('the provider was not asked')
          return { seen, held, status: res.status }
        } finally {
          spy.mockRestore()
        }
      }

      it('keeps the code and the moment with the document BEFORE the event is sent, and gives the provider those', async () => {
        const documentId = await accepted()
        const first = await attempt(documentId, 'wrong customer', {
          voided: false,
          byAuthority: true
        })
        expect(first.seen.code).toMatch(
          /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/
        )
        // While the provider ran, the row already held the very same code and moment
        expect(first.held.code).toBe(first.seen.code)
        expect(first.held.at?.toISOString()).toBe(first.seen.at)
        const row = await rowOf(documentId)
        expect([row.voidEventCode, row.voidEventAt?.toISOString()]).toEqual([
          first.seen.code,
          first.seen.at
        ])
      })

      it('sends the same code and the same moment when the refused event is corrected and sent again', async () => {
        const documentId = await accepted()
        const first = await attempt(documentId, 'wrong customer', {
          voided: false,
          byAuthority: true
        })
        const second = await attempt(documentId, 'the customer asked for it', {
          voided: false,
          byAuthority: true
        })
        // Another reason makes another request for the provider, and the same event for the authority
        expect(second.seen.keyReason).not.toBe(first.seen.keyReason)
        expect(second.seen.code).toBe(first.seen.code)
        expect(second.seen.at).toBe(first.seen.at)
      })

      it('keeps the moment of the first attempt when the retry is another day, and makes a new event once the 24 hours are over', async () => {
        const documentId = await accepted()
        const first = await attempt(documentId, 'a', { voided: false, byAuthority: true })
        // The first attempt and its refusal were 20 hours ago
        const past = new Date(Date.now() - 20 * HOUR)
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { voidEventAt: past, voidRejectedAt: past }
        })
        const retry = await attempt(documentId, 'b', { voided: false, byAuthority: true })
        expect(retry.seen.code).toBe(first.seen.code)
        expect(retry.seen.at).toBe(past.toISOString())
        // 25 hours ago: the window to correct it is over, so it is a new event (this refusal restarts the window)
        const old = new Date(Date.now() - 25 * HOUR)
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { voidEventAt: old, voidRejectedAt: old }
        })
        const fresh = await attempt(documentId, 'c', { voided: false, byAuthority: true })
        expect(fresh.seen.code).not.toBe(first.seen.code)
        expect(new Date(fresh.seen.at).getTime()).toBeGreaterThan(old.getTime() + 24 * HOUR)
      })

      it('makes a new event when the first attempt is older than the cap, however recent the last refusal is', async () => {
        const documentId = await accepted()
        const first = await attempt(documentId, 'a', { voided: false, byAuthority: true })
        // Refused again and again every day: the window is open, but the event was first made four days ago
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { voidEventAt: new Date(Date.now() - 96 * HOUR), voidRejectedAt: new Date() }
        })
        const next = await attempt(documentId, 'b', { voided: false, byAuthority: true })
        expect(next.seen.code).not.toBe(first.seen.code)
      })

      it('keeps them when nothing was answered, and the next attempt is the same event', async () => {
        const documentId = await accepted()
        const spy = jest.spyOn(provider(), 'void').mockRejectedValue(new Error('no answer'))
        try {
          await asAdminA().post(ApiRoutes.fiscal.documents.void(documentId)).send({ reason: 'a' })
        } finally {
          spy.mockRestore()
        }
        const kept = await rowOf(documentId)
        expect(kept.voidEventCode).not.toBeNull()
        // The claim is held until its lease ends: the lease is over for the next attempt
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { voidClaimKey: null, voidClaimUntil: null }
        })
        const next = await attempt(documentId, 'b', { voided: false, byAuthority: true })
        expect(next.seen.code).toBe(kept.voidEventCode)
      })

      it('makes another code only when the authority refused the code itself', async () => {
        const documentId = await accepted()
        const first = await attempt(documentId, 'a', {
          voided: false,
          byAuthority: true,
          eventCodeRefused: true
        })
        const cleared = await rowOf(documentId)
        expect([cleared.voidEventCode, cleared.voidEventAt]).toEqual([null, null])
        // The refusal still opened the window to correct and send it again
        expect(cleared.voidRejectedAt).not.toBeNull()
        const second = await attempt(documentId, 'a', { voided: false, byAuthority: true })
        expect(second.seen.code).not.toBe(first.seen.code)
      })

      it('forgets the event when the provider stopped before sending anything: nothing was refused', async () => {
        const documentId = await accepted()
        await attempt(documentId, 'a', { voided: false, byAuthority: false })
        const row = await rowOf(documentId)
        expect([row.voidEventCode, row.voidEventAt]).toEqual([null, null])
      })

      it('clears them when the invalidation is accepted', async () => {
        const documentId = await accepted()
        await attempt(documentId, 'a', { voided: false, byAuthority: true })
        expect((await rowOf(documentId)).voidEventCode).not.toBeNull()
        const done = await attempt(documentId, 'a', { voided: true })
        expect(done.status).toBe(OK)
        const row = await rowOf(documentId)
        expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
        expect([row.voidEventCode, row.voidEventAt]).toEqual([null, null])
      })

      // The guard and the check of the table, as the two roles that write it (one statement per transaction, always rolled back: a statement
      // that fails aborts its transaction). Taking a column out of the list of the guard, or the check, must fail here.
      describe.each([DatabaseRoles.APP, DatabaseRoles.WORKER])('as the role %s', role => {
        const raw = new pg.Client({ connectionString: connectionUrls().owner })
        beforeAll(async () => {
          await raw.connect()
        })
        afterAll(async () => {
          await raw.end().catch(() => undefined)
        })
        // The outcome of one statement as that role: the rows it changed, or the message the database refused it with
        const run = async (
          sql: string,
          values: unknown[]
        ): Promise<{ rows: number } | { refused: string }> => {
          await raw.query('BEGIN')
          try {
            await raw.query(`SET LOCAL ROLE ${role}`)
            // The context of the organization and the store, as the api and the worker open it: with row security enforced (the CI shard), a
            // statement with no context sees no row and the guard would never run
            await raw.query(
              "SELECT set_config('app.store_ids', $1, true), set_config('app.organization_ids', $2, true)",
              [ctx.storeA.id, ctx.orgA.id]
            )
            const result = await raw.query(sql, values)
            return { rows: result.rowCount ?? 0 }
          } catch (error) {
            return { refused: (error as Error).message }
          } finally {
            await raw.query('ROLLBACK').catch(() => undefined)
          }
        }
        const refusedWith = (pattern: RegExp): { refused: string } => ({
          refused: expect.stringMatching(pattern) as string
        })
        const EVENT = ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA']
        const update = (set: string, values: unknown[], id: string) =>
          run(`UPDATE fiscal_documents SET ${set} WHERE id = $${values.length + 1}`, [
            ...values,
            id
          ])
        const dropRow = (id: string) => run('DEL' + 'ETE FROM fiscal_documents WHERE id = $1', [id])
        const gone = refusedWith(/never deleted|permission denied/)

        it('lets an accepted row change the event and nothing else, and never be removed', async () => {
          const documentId = await accepted()
          expect(
            await update('void_event_code = $1, void_event_at = now()', EVENT, documentId)
          ).toEqual({ rows: 1 })
          expect(
            await update(
              `void_event_code = $1, void_event_at = now(), void_claim_key = $2, void_claim_until = (now() AT TIME ZONE 'UTC')`,
              [...EVENT, 'k'],
              documentId
            )
          ).toEqual({ rows: 1 })
          for (const set of [
            'total_cents = 1',
            "issuer_snapshot = '{}'::jsonb",
            "external_number = 'x'",
            "status = 'queued'"
          ]) {
            expect(await update(set, [], documentId)).toEqual(refusedWith(/immutable/))
          }
          // A change next to the event is refused as a whole
          expect(
            await update(
              'void_event_code = $1, void_event_at = now(), total_cents = 1',
              EVENT,
              documentId
            )
          ).toEqual(refusedWith(/immutable/))
          expect(await dropRow(documentId)).toEqual(gone)
        })

        it('lets a voided row change nothing, not even the event columns to NULL', async () => {
          const documentId = await accepted()
          const voided = await asAdminA()
            .post(ApiRoutes.fiscal.documents.void(documentId))
            .send({ reason: 'wrong customer' })
          expect(voided.status).toBe(OK)
          for (const set of [
            'void_event_code = NULL',
            'void_event_at = NULL',
            'void_event_code = NULL, void_event_at = NULL',
            'total_cents = 1'
          ]) {
            expect(await update(set, [], documentId)).toEqual(
              refusedWith(/voided fiscal document does not change/)
            )
          }
          expect(await dropRow(documentId)).toEqual(gone)
        })

        it('holds the check of the event: both columns or neither, 1 to 64 characters, accepted only', async () => {
          const documentId = await accepted()
          const check = refusedWith(/fiscal_documents_void_event_chk/)
          expect(await update('void_event_code = $1', EVENT, documentId)).toEqual(check)
          expect(await update('void_event_at = now()', [], documentId)).toEqual(check)
          expect(
            await update(
              'void_event_code = $1, void_event_at = now()',
              ['A'.repeat(65)],
              documentId
            )
          ).toEqual(check)
          expect(
            await update('void_event_code = $1, void_event_at = now()', [''], documentId)
          ).toEqual(check)
          expect(
            await update(
              'void_event_code = $1, void_event_at = now()',
              ['A'.repeat(64)],
              documentId
            )
          ).toEqual({ rows: 1 })
          // A document voided with its event left in place, and an event on a document that is not accepted
          expect(
            await update(
              "status = 'voided', void_reason = 'r', voided_at = now(), void_event_code = $1, void_event_at = now()",
              EVENT,
              documentId
            )
          ).toEqual(check)
          await owner.fiscalDocument.update({
            where: { id: documentId },
            data: { voidEventCode: EVENT[0] ?? '', voidEventAt: new Date() }
          })
          expect(
            await update("status = 'voided', void_reason = 'r', voided_at = now()", [], documentId)
          ).toEqual(check)
          const queued = await sale()
          expect(
            await update('void_event_code = $1, void_event_at = now()', EVENT, queued.documentId)
          ).toEqual(check)
        })
      })

      it('lets the database change them only on an accepted document, both together', async () => {
        const documentId = await accepted()
        await expect(
          owner.fiscalDocument.update({
            where: { id: documentId },
            data: { voidEventCode: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', voidEventAt: new Date() }
          })
        ).resolves.toBeDefined()
        // The code without its moment, or an empty one, is no event
        await expect(
          owner.fiscalDocument.update({ where: { id: documentId }, data: { voidEventAt: null } })
        ).rejects.toThrow()
        await expect(
          owner.fiscalDocument.update({ where: { id: documentId }, data: { voidEventCode: '' } })
        ).rejects.toThrow()
        // Any other column of an accepted row is still immutable
        await expect(
          owner.fiscalDocument.update({ where: { id: documentId }, data: { totalCents: 1 } })
        ).rejects.toThrow(/immutable/)
        // A document that is not accepted has no event to send again
        const queued = await sale()
        await expect(
          owner.fiscalDocument.update({
            where: { id: queued.documentId },
            data: { voidEventCode: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', voidEventAt: new Date() }
          })
        ).rejects.toThrow()
      })

      // D13b-2b-1: the event the issuer signed is kept sealed, by the statement that voids the document and by nothing else
      describe('the signed event of the invalidation', () => {
        const SIGNED = {
          content: { codigoGeneracion: 'SIGNED-EVENT-FIXTURE' },
          signature: 'hdr.pay.sig'
        }
        const openEvent = (documentId: string, bytes: Uint8Array | null) =>
          bytes === null
            ? null
            : app
                .get(CredentialCipher)
                .open(bytes, fiscalDocumentVoidEventAad(ctx.orgA.id, documentId))
        const voidWith = async (
          documentId: string,
          answer: { voided: boolean; byAuthority?: boolean; event?: typeof SIGNED }
        ) => {
          const spy = jest.spyOn(provider(), 'void').mockResolvedValue({
            reason: '020',
            response: { selloRecibido: 'S'.repeat(40) },
            ...answer
          })
          try {
            return await asAdminA()
              .post(ApiRoutes.fiscal.documents.void(documentId))
              .send({ reason: 'wrong customer' })
          } finally {
            spy.mockRestore()
          }
        }

        it('seals what the provider signed, in the statement that voids, and keeps nothing readable in the row', async () => {
          const documentId = await accepted()
          expect((await voidWith(documentId, { voided: true, event: SIGNED })).status).toBe(OK)
          const row = await rowOf(documentId)
          expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
          expect(openEvent(documentId, row.voidEventEncrypted)).toEqual({
            event: SIGNED.content,
            signature: SIGNED.signature
          })
          // Sealed: neither the signature nor the content is in the bytes
          const bytes = Buffer.from(row.voidEventEncrypted ?? new Uint8Array())
          expect(bytes.includes(Buffer.from(SIGNED.signature))).toBe(false)
          expect(bytes.includes(Buffer.from('SIGNED-EVENT-FIXTURE'))).toBe(false)
          const trail = await waitForAuditEntries(owner, {
            action: AuditAction.FISCAL_DOCUMENT_VOIDED,
            resourceId: documentId
          })
          expect(trail[0]?.metadata).toMatchObject({ voidEvent: VoidEventStates.KEPT })
        })

        it('keeps none when the authority refuses, and a retry keeps only the event of the attempt it accepted', async () => {
          const documentId = await accepted()
          const old = { content: { codigoGeneracion: 'OLD-EVENT' }, signature: 'old.old.old' }
          const refused = await voidWith(documentId, {
            voided: false,
            byAuthority: true,
            event: old
          })
          expect(refused.status).toBe(CONFLICT)
          expect((await rowOf(documentId)).voidEventEncrypted).toBeNull()
          expect((await voidWith(documentId, { voided: true, event: SIGNED })).status).toBe(OK)
          expect(openEvent(documentId, (await rowOf(documentId)).voidEventEncrypted)).toEqual({
            event: SIGNED.content,
            signature: SIGNED.signature
          })
        })

        it('keeps none for an invalidation the authority already held (no event of ours to give)', async () => {
          const documentId = await accepted()
          expect((await voidWith(documentId, { voided: true })).status).toBe(OK)
          const row = await rowOf(documentId)
          expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
          expect(row.voidEventEncrypted).toBeNull()
          const trail = await waitForAuditEntries(owner, {
            action: AuditAction.FISCAL_DOCUMENT_VOIDED,
            resourceId: documentId
          })
          expect(trail[0]?.metadata).toMatchObject({ voidEvent: VoidEventStates.NONE })
        })

        it('voids all the same when the event cannot be sealed, and leaves no trace of it in the logs', async () => {
          const documentId = await accepted()
          const logged: string[] = []
          const capture = (...args: unknown[]) => logged.push(JSON.stringify(args))
          const spies = (['error', 'warn', 'info'] as const).map(level =>
            jest.spyOn(PinoLogger.prototype, level).mockImplementation(capture as never)
          )
          try {
            const unreadable = { content: { big: BigInt(1) }, signature: 'secret.sig.value' }
            expect(
              (await voidWith(documentId, { voided: true, event: unreadable as never })).status
            ).toBe(OK)
          } finally {
            spies.forEach(spy => spy.mockRestore())
          }
          // The fault was logged (so it is not silent) and said nothing of the event
          expect(logged.join('')).toMatch(/could not be sealed/)
          const row = await rowOf(documentId)
          expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
          expect(row.voidEventEncrypted).toBeNull()
          expect(logged.join('')).not.toMatch(/secret\.sig\.value|BigInt/)
          const trail = await waitForAuditEntries(owner, {
            action: AuditAction.FISCAL_DOCUMENT_VOIDED,
            resourceId: documentId
          })
          expect(trail[0]?.metadata).toMatchObject({ voidEvent: VoidEventStates.NOT_SEALED })
        })

        it('refuses a sealed event on a document that is not voided, whoever writes it', async () => {
          const documentId = await accepted()
          await expect(
            owner.fiscalDocument.update({
              where: { id: documentId },
              data: { voidEventEncrypted: new Uint8Array([2, 1, 2, 3]) }
            })
          ).rejects.toThrow()
        })
      })
    })

    // HC-205: the key of an invalidation carries its reason, so a second request with another reason must not reach the authority while
    // the first one holds the document
    // Step 7.3-S11a: the claim of a submission has an owner. An attempt that was taken over (its lease ended) can no longer decide the
    // document: every write of an attempt compares the token it was given with the one the row holds.
    describe('the owner token of a claim', () => {
      type Late = {
        reject(id: string, org: string, token: string, reason: string): Promise<void>
        accept(
          id: string,
          org: string,
          token: string,
          built: {
            documentType: string
            payload: Record<string, unknown>
            missingReceiverFields: string[]
          },
          result: { externalNumber: string }
        ): Promise<void>
        requeueAndFail(org: string, id: string, token: string, message: string): Promise<never>
      }
      const late = () => documents as unknown as Late
      const built = { documentType: 'x', payload: {}, missingReceiverFields: [] }
      const heldBy = async (documentId: string, token: string) => {
        await owner.fiscalDocument.update({
          where: { id: documentId },
          data: { status: FiscalDocumentStatus.SUBMITTED, claimToken: token, attempts: 1 }
        })
      }
      const stateOf = (documentId: string) =>
        owner.fiscalDocument.findUniqueOrThrow({
          where: { id: documentId },
          select: { status: true, claimToken: true, externalNumber: true, rejectionReason: true }
        })

      it('refuses the refusal, the acceptance and the requeue of an attempt that was taken over', async () => {
        const { documentId } = await sale()
        await heldBy(documentId, 'owner-b')
        await late().reject(documentId, ctx.orgA.id, 'owner-a', 'LATE')
        await late().accept(documentId, ctx.orgA.id, 'owner-a', built, { externalNumber: 'LATE-1' })
        await expect(
          late().requeueAndFail(ctx.orgA.id, documentId, 'owner-a', 'late')
        ).rejects.toThrow('late')
        expect(await stateOf(documentId)).toEqual({
          status: FiscalDocumentStatus.SUBMITTED,
          claimToken: 'owner-b',
          externalNumber: null,
          rejectionReason: null
        })
      })

      it('lets the owner decide, and the decision leaves no token', async () => {
        const { documentId } = await sale()
        await heldBy(documentId, 'owner-b')
        await late().accept(documentId, ctx.orgA.id, 'owner-b', built, { externalNumber: 'OK-1' })
        expect(await stateOf(documentId)).toMatchObject({
          status: FiscalDocumentStatus.ACCEPTED,
          claimToken: null,
          externalNumber: 'OK-1'
        })
        const other = await sale()
        await heldBy(other.documentId, 'owner-b')
        await late().reject(other.documentId, ctx.orgA.id, 'owner-b', 'NO')
        expect(await stateOf(other.documentId)).toMatchObject({
          status: FiscalDocumentStatus.REJECTED,
          claimToken: null
        })
        const queued = await sale()
        await heldBy(queued.documentId, 'owner-b')
        await expect(
          late().requeueAndFail(ctx.orgA.id, queued.documentId, 'owner-b', 'again')
        ).rejects.toThrow('again')
        expect(await stateOf(queued.documentId)).toMatchObject({
          status: FiscalDocumentStatus.QUEUED,
          claimToken: null
        })
      })

      it('takes over an expired claim with a new token, and the old owner then decides nothing', async () => {
        const { documentId } = await sale()
        await patchReceiver(documentId, { taxId: `${SimulatorRules.UNAVAILABLE}-9`, name: 'Ana' })
        await heldBy(documentId, 'owner-a')
        await owner.$executeRaw`UPDATE fiscal_documents SET updated_at = now() - interval '1 day' WHERE id = ${documentId}`
        // The takeover: the provider is down, so the attempt that took it over gives it back and fails
        await expect(documents.submit(ctx.orgA.id, documentId)).rejects.toThrow(/did not answer/)
        expect((await stateOf(documentId)).claimToken).toBeNull()
        await late().accept(documentId, ctx.orgA.id, 'owner-a', built, { externalNumber: 'LATE-2' })
        expect((await stateOf(documentId)).status).toBe(FiscalDocumentStatus.QUEUED)
      })

      it('lets one of two concurrent claimants send, and the other waits', async () => {
        const { documentId } = await sale()
        const outcomes = await Promise.allSettled([
          documents.submit(ctx.orgA.id, documentId),
          documents.submit(ctx.orgA.id, documentId)
        ])
        expect(outcomes.filter(o => o.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
        expect(row.attempts).toBe(1)
        expect(row.claimToken).toBeNull()
      })

      it('lets one of two concurrent claimants take over an expired claim', async () => {
        const { documentId } = await sale()
        await heldBy(documentId, 'owner-a')
        await owner.$executeRaw`UPDATE fiscal_documents SET updated_at = now() - interval '1 day' WHERE id = ${documentId}`
        await Promise.allSettled([
          documents.submit(ctx.orgA.id, documentId),
          documents.submit(ctx.orgA.id, documentId)
        ])
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
        // One takeover: the attempt that held it counted 1, the one that took it over counts the second; the other found it held
        expect(row.attempts).toBe(2)
        expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
        expect(row.claimToken).toBeNull()
      })

      it('refuses, in the database, a decided document that holds a token', async () => {
        const { documentId } = await sale()
        await documents.submit(ctx.orgA.id, documentId)
        await expect(
          owner.fiscalDocument.update({ where: { id: documentId }, data: { claimToken: 'x' } })
        ).rejects.toThrow()
      })
    })

    // The guard of the database: an accepted document holds or frees a claim and nothing else
    it('lets an accepted document change only the claim of its invalidation', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      await expect(
        owner.fiscalDocument.update({
          where: { id: documentId },
          data: { voidClaimKey: 'k', voidClaimUntil: new Date(Date.now() + 60_000) }
        })
      ).resolves.toBeDefined()
      await expect(
        owner.fiscalDocument.update({ where: { id: documentId }, data: { voidReason: 'x' } })
      ).rejects.toThrow()
    })

    it('refuses a second invalidation with another reason while one holds the document, and lets it go after the lease', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { voidClaimKey: 'another-request', voidClaimUntil: new Date(Date.now() + 180_000) }
      })
      const blocked = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'a different reason' })
      expect(blocked.status).toBe(CONFLICT)
      expect(JSON.stringify(blocked.body)).toContain(FiscalConflictReasons.VOID_IN_PROGRESS)
      const still = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(still.status).toBe(FiscalDocumentStatus.ACCEPTED)
      // Not even the same request again while the claim is live: the first one is asking the provider
      const twin = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'a different reason' })
      expect(twin.status).toBe(CONFLICT)

      await owner.fiscalDocument.update({
        where: { id: documentId },
        data: { voidClaimUntil: new Date(Date.now() - 1000) }
      })
      const voided = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'a different reason' })
      expect(voided.status).toBe(OK)
      const done = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      expect(done.status).toBe(FiscalDocumentStatus.VOIDED)
      expect(done.voidClaimKey).toBeNull()
      expect(done.voidClaimUntil).toBeNull()
    })
  })

  describe('reading and permissions', () => {
    it('lists the documents of the organization with the receiver minimized', async () => {
      const { documentId } = await sale()
      await patchReceiver(documentId, { taxId: '0614-010101-101-1', name: 'Ana Receptora' })
      const list = await asAdminA().get(ApiRoutes.fiscal.documents.list)
      expect(list.status).toBe(OK)
      expect(JSON.stringify(list.body)).not.toContain('0614-010101-101-1')
      // The name is minimized as the tax id is: the list and the detail show the first letter and a fixed fill, never the length
      expect(JSON.stringify(list.body)).not.toContain('Receptora')
      expect(JSON.stringify(list.body)).toContain('A***********')
      const one = await asAdminA().get(ApiRoutes.fiscal.documents.byId(documentId))
      expect(
        (one.body as { data: { receiver: { taxIdMasked: string } } }).data.receiver.taxIdMasked
      ).toBe('********1011')
      expect(JSON.stringify(one.body)).not.toContain('Receptora')
      expect((one.body as { data: { receiver: { name: string } } }).data.receiver.name).toBe(
        'A***********'
      )
    })

    it('flags a document that is stuck, says what a person may do with it, and counts what needs a person over the whole organization', async () => {
      type Page = { attention: { rejected: number; stuck: number } }
      type One = { data: { stuck: boolean; allowedActions: { retry: boolean; void: boolean } } }
      const attentionOf = async (who = asAdminA()): Promise<Page['attention']> =>
        ((await who.get(`${ApiRoutes.fiscal.documents.list}?limit=1`)).body as Page).attention
      const before = await attentionOf()
      const otherBefore = await attentionOf(api(app, ctx.adminB, ctx.storeB))

      const stuck = await sale()
      const retrying = await sale()
      const refused = await sale()
      const ids = [stuck.documentId, retrying.documentId, refused.documentId]
      const originals = await owner.fiscalDocument.findMany({
        where: { id: { in: ids } },
        select: { id: true, status: true, attempts: true }
      })
      try {
        await owner.fiscalDocument.update({
          where: { id: stuck.documentId },
          data: { status: FiscalDocumentStatus.QUEUED, attempts: FiscalLimits.MAX_ATTEMPTS }
        })
        await owner.fiscalDocument.update({
          where: { id: retrying.documentId },
          data: { status: FiscalDocumentStatus.QUEUED, attempts: FiscalLimits.MAX_ATTEMPTS - 1 }
        })
        await owner.fiscalDocument.update({
          where: { id: refused.documentId },
          data: { status: FiscalDocumentStatus.REJECTED, attempts: 1 }
        })

        const read = async (id: string): Promise<One['data']> =>
          ((await asAdminA().get(ApiRoutes.fiscal.documents.byId(id))).body as One).data
        expect(await read(stuck.documentId)).toMatchObject({
          stuck: true,
          allowedActions: { retry: true, void: false }
        })
        expect(await read(retrying.documentId)).toMatchObject({ stuck: false })
        expect(await read(refused.documentId)).toMatchObject({
          stuck: false,
          allowedActions: { retry: true }
        })
        const after = await attentionOf()
        expect(after.stuck - before.stuck).toBe(1)
        expect(after.rejected - before.rejected).toBe(1)
        // The count is the organization's own, whatever the page is
        expect(await attentionOf(api(app, ctx.adminB, ctx.storeB))).toEqual(otherBefore)
      } finally {
        // The documents of this test go back to the state the sale left them in: the tests that follow read the same organization
        for (const original of originals) {
          await owner.fiscalDocument.update({
            where: { id: original.id },
            data: { status: original.status, attempts: original.attempts }
          })
        }
      }
    })

    it('refuses a cursor that is not a correlative', async () => {
      const answer = await asAdminA().get(`${ApiRoutes.fiscal.documents.list}?cursor=9999999999`)
      expect(answer.status).toBe(BAD_REQUEST)
    })

    it('asks FISCAL_VIEW to read and FISCAL_MANAGE to write', async () => {
      const reader = await actorWithPermissions(owner, app, {
        prefix,
        name: 'fiscal-reader',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        permissions: [Permissions.FISCAL_VIEW]
      })
      const asReader = api(app, reader, ctx.storeA)
      expect((await asReader.get(ApiRoutes.fiscal.documents.list)).status).toBe(OK)
      // Whoever reads the documents with FISCAL_VIEW alone reads no customer's name (QA HC-206)
      const named = await sale()
      await patchReceiver(named.documentId, { taxId: '0614-010101-101-1', name: 'Zoila Lectora' })
      const readerList = await asReader.get(ApiRoutes.fiscal.documents.list)
      const readerOne = await asReader.get(ApiRoutes.fiscal.documents.byId(named.documentId))
      for (const body of [readerList.body, readerOne.body]) {
        expect(JSON.stringify(body)).not.toContain('Lectora')
        expect(JSON.stringify(body)).not.toContain('Zoila')
      }
      expect((await asReader.put(ApiRoutes.fiscal.issuer).send(ISSUER)).status).toBe(FORBIDDEN)
      const { documentId } = await sale()
      expect((await asReader.post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(
        FORBIDDEN
      )
      // A member with neither reads nothing
      expect(
        (await api(app, ctx.viewerA, ctx.storeA).get(ApiRoutes.fiscal.documents.list)).status
      ).toBe(FORBIDDEN)
    })

    it('does not show a document of another organization, and answers 404 to its id', async () => {
      const { documentId } = await sale()
      const other = api(app, ctx.adminB, ctx.storeB)
      expect((await other.get(ApiRoutes.fiscal.documents.byId(documentId))).status).toBe(NOT_FOUND)
      expect((await other.post(ApiRoutes.fiscal.documents.retry(documentId))).status).toBe(
        NOT_FOUND
      )
      const list = await other.get(ApiRoutes.fiscal.documents.list)
      expect((list.body as { data: unknown[] }).data).toEqual([])
    })
  })

  describe('the details of an invalidation (Step 4B.7c-4)', () => {
    const responsible = { name: 'Ana Pérez', idType: '13', idNumber: '012345678' }
    const requester = { name: 'Luis Gómez', idType: '36', idNumber: '06140101011011' }
    const voidWith = (documentId: string, body: Record<string, unknown>) =>
      asAdminA()
        .post(ApiRoutes.fiscal.documents.void(documentId))
        .send({ reason: 'wrong customer', ...body })
    // The replacement of an accepted document as the database keeps it: an accepted document is immutable and a replacement is made by the
    // lifecycle, so the tests make it as a copy of the original that names it (same order), changed as the case needs
    const replacementOf = async (documentId: string, over: Record<string, unknown> = {}) => {
      const mine = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } })
      const id = randomUUID()
      // The sealed values are bound to their row: the copy has its own id, so its values are sealed again against it
      const cipher = app.get(CredentialCipher)
      const again = (
        bytes: Uint8Array,
        aadOf: (org: string, row: string) => string
      ): Uint8Array<ArrayBuffer> =>
        new Uint8Array(
          cipher.sealBindable(
            cipher.open(bytes, aadOf(mine.organizationId, mine.id)),
            aadOf(mine.organizationId, id)
          )
        )
      return owner.fiscalDocument.create({
        data: {
          ...mine,
          id,
          receiverEncrypted: again(mine.receiverEncrypted, fiscalDocumentReceiverAad),
          builtPayloadEncrypted:
            mine.builtPayloadEncrypted === null
              ? null
              : again(mine.builtPayloadEncrypted, fiscalDocumentPayloadAad),
          replacesDocumentId: documentId,
          sequenceNumber: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000),
          correlative: null,
          correlativeScopeKey: null,
          issuerSnapshot: mine.issuerSnapshot as object,
          providerData: mine.providerData ?? DatabaseNull,
          response: mine.response ?? DatabaseNull,
          voidResponse: DatabaseNull,
          linesSnapshot: mine.linesSnapshot as object,
          ...over
        }
      })
    }

    it('hands the kind, the people and the replacement to the provider, with the replacement as it was accepted', async () => {
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      if (provider === undefined) throw new Error('the simulator is registered in test')
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const replacement = await replacementOf(documentId)
      const spy = jest.spyOn(provider, 'void')
      try {
        const answer = await voidWith(documentId, {
          kind: FiscalVoidKind.CORRECTION,
          responsible,
          requester,
          replacementDocumentId: replacement.id
        })
        expect(answer.status).toBe(OK)
        const details = spy.mock.calls[0]?.[3]
        expect(details).toMatchObject({ kind: FiscalVoidKind.CORRECTION, responsible, requester })
        expect(details?.replacement).toMatchObject({
          documentType: replacement.documentType,
          externalNumber: replacement.externalNumber
        })
        // The trail says the kind and the replacement, and never the number of an identity document
        const trail = await waitForAuditEntries(owner, {
          action: AuditAction.FISCAL_DOCUMENT_VOIDED,
          userId: ctx.adminA.id,
          resourceId: documentId
        })
        const metadata = JSON.stringify(trail.map(entry => entry.metadata))
        expect(metadata).toContain('"voidKind":"correction"')
        expect(metadata).toContain(replacement.id)
        expect(metadata).not.toContain(responsible.idNumber)
        // Without any of it the provider is told only the reason
        const plain = await sale()
        await documents.submit(ctx.orgA.id, plain.documentId)
        expect((await voidWith(plain.documentId, {})).status).toBe(OK)
        expect(spy.mock.calls[1]?.[3]).toEqual({})
      } finally {
        spy.mockRestore()
      }
    })

    it('refuses a replacement that was not made for this document, or is not an accepted document of the organization', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const queued = await sale()
      const unrelated = await sale()
      await documents.submit(ctx.orgA.id, unrelated.documentId)
      // The document itself, one that is not accepted, one that does not exist, an accepted one of another sale, and the document of
      // another organization
      const foreign = await createOrder(owner, { storeId: ctx.storeB.id })
      const other = await replacementOf(documentId, {
        replacesDocumentId: null,
        organizationId: ctx.orgB.id,
        storeId: ctx.storeB.id,
        orderId: foreign.id
      })
      // One that replaces it but was made in the other environment or with another provider is not taken either
      for (const change of [
        { environment: FiscalEnvironment.PRODUCTION },
        { providerId: 'another' }
      ]) {
        const fresh = await sale()
        await documents.submit(ctx.orgA.id, fresh.documentId)
        const made = await replacementOf(fresh.documentId, change)
        const answer = await voidWith(fresh.documentId, {
          kind: FiscalVoidKind.CORRECTION,
          responsible,
          requester,
          replacementDocumentId: made.id
        })
        expect(answer.status).toBe(NOT_FOUND)
      }
      // The document of the other organization stays (a fiscal document is never deleted): this block runs after the ones that read
      // the list of that organization
      for (const replacementDocumentId of [
        documentId,
        queued.documentId,
        unrelated.documentId,
        randomUUID(),
        other.id
      ]) {
        const answer = await voidWith(documentId, {
          kind: FiscalVoidKind.CORRECTION,
          responsible,
          requester,
          replacementDocumentId
        })
        expect(answer.status).toBe(NOT_FOUND)
      }
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('says the evidence cannot be read when the replacement has no sealed copy', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      const bare = await replacementOf(documentId, { builtPayloadEncrypted: null })
      const answer = await voidWith(documentId, {
        kind: FiscalVoidKind.CORRECTION,
        responsible,
        requester,
        replacementDocumentId: bare.id
      })
      expect(answer.status).toBe(CONFLICT)
      expect((answer.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.FISCAL_PROVIDER_UNAVAILABLE
      )
      expect(await statusOf(documentId)).toBe(FiscalDocumentStatus.ACCEPTED)
    })

    it('refuses a body with a kind that does not exist, a person with no number, or a field it does not know', async () => {
      const { documentId } = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      for (const body of [
        { kind: 'nope' },
        { requester: { name: 'x', idType: '1' } },
        { responsible: { ...responsible, extra: 1 } },
        { replacementDocumentId: 'not-a-uuid' },
        { surprise: true }
      ]) {
        expect((await voidWith(documentId, body)).status).toBe(BAD_REQUEST)
      }
    })
  })
})
