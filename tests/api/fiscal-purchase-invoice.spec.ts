import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions, RoleNames } from '@platform/core/auth'
import { CredentialCipher, fiscalDocumentReceiverAad } from '@platform/core/crypto'
import { ensureMembership, type OwnerClient } from '@platform/core/database-testing'
import {
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn
} from '@platform/core/domain'
import { FiscalDocumentsService, FiscalProviderRegistry } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { createOrder } from '../builders'
import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { createActor, seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { type Actor, api } from '../helpers/http'
import { unopenableSealed } from '../helpers/sealed-fixture'

const OK = 200
const CREATED = 201
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409
const BAD_REQUEST = 400

interface ErrorBody {
  error: { code: string; metadata?: { reason?: string } }
}
interface DocumentBody {
  data: {
    id: string
    storeId: string
    orderId: string | null
    purchaseId: string | null
    kind: string
    status: string
    totalCents: number
  }
}

const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const SELLER_ADDRESS = { department: '06', municipality: '14', complement: 'Calle Privada 77' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const SECRET = 'not-a-real-signing-key-1234567890'
const ISSUE = {
  address: SELLER_ADDRESS,
  email: 'vendedora@example.com',
  paymentMethod: 'CASH'
}

// The invoice of an excluded subject (type 14) made from a record of the purchases (D20c): the real lifecycle on the simulator, which declares a
// purchase document. The record is the organization's; the invoice belongs to the store where it was issued and is read and acted on by who
// reaches that store. The seller is sealed in the record and in the document and is in no log, error, audit row or answer.
describe('The invoice of an excluded subject, made from a purchase record (D20c)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService
  // Manages the fiscal documents and the purchases in A and in A2
  let both: Actor
  // The same, in A2 only: a document of A does not exist for them
  let onlyA2: Actor
  // Manages the fiscal documents in A but holds no permission over purchases
  let noPurchases: Actor
  // Manages the purchases in A but holds no permission over the fiscal documents
  let noFiscal: Actor

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
    for (const [admin, store] of [
      [ctx.adminA, ctx.storeA],
      [ctx.adminB, ctx.storeB]
    ] as const) {
      const issuer = await api(app, admin, store)
        .put(ApiRoutes.fiscal.issuer)
        .send({
          providerId: SIMULATOR_PROVIDER_ID,
          legalName: 'Purchase Invoice Issuer',
          taxId: 'ISSUER-TAX-ID',
          address: { line1: 'Calle 1', city: 'Ciudad' },
          environment: FiscalEnvironment.SANDBOX,
          issueOn: FiscalIssueOn.DELIVERED,
          credentials: { signingKey: SECRET }
        })
      expect(issuer.status).toBe(OK)
    }
    both = await createActor(owner, app, {
      prefix,
      name: `both${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    await ensureMembership(owner, {
      userId: both.id,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA2.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    onlyA2 = await createActor(owner, app, {
      prefix,
      name: `onlya2${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA2.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    noPurchases = await actorWithPermissions(owner, app, {
      prefix,
      name: `nopurchases${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FISCAL_VIEW, Permissions.FISCAL_MANAGE]
    })
    noFiscal = await actorWithPermissions(owner, app, {
      prefix,
      name: `nofiscal${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FINANCE_MANAGE_PURCHASES]
    })
  })
  afterAll(async () => {
    jest.restoreAllMocks()
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  const asAdminA = () => api(app, ctx.adminA, ctx.storeA)
  const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error

  // A record of the organization A (kind service: ten per cent of 20 000 is withheld)
  async function record(extra: Record<string, unknown> = {}): Promise<string> {
    const made = await asAdminA()
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }],
        ...extra
      })
    expect(made.status).toBe(CREATED)
    return (made.body as { id: string }).id
  }
  const issue = (
    who: Actor,
    store: TestContext['storeA'],
    purchaseId: string,
    body: object = ISSUE
  ) => api(app, who, store).post(ApiRoutes.excludedSubjectPurchases.invoice(purchaseId)).send(body)
  const countOf = (purchaseId: string) =>
    owner.fiscalDocument.count({ where: { purchaseId, organizationId: ctx.orgA.id } })

  describe('making it', () => {
    it('makes a queued purchase document in the store of the request, with no order, the seller sealed and the withholding of the record', async () => {
      const purchaseId = await record()
      const made = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(made.status).toBe(CREATED)
      const body = made.body as DocumentBody
      expect(body.data).toMatchObject({
        kind: FiscalDocumentKind.PURCHASE,
        status: FiscalDocumentStatus.QUEUED,
        orderId: null,
        purchaseId,
        storeId: ctx.storeA.id,
        totalCents: 20_000
      })
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: body.data.id } })
      expect(row.organizationId).toBe(ctx.orgA.id)
      expect(row.taxCents).toBe(0)
      expect(row.linesSnapshot).toMatchObject({
        withheldIncomeTaxCents: 2_000,
        paymentMethod: 'CASH',
        pricesIncludeTax: false
      })
      // The seller and the address are sealed in the receiver, in no column in the clear
      const bytes = Buffer.from(row.receiverEncrypted)
      expect(bytes.includes(SELLER.name)).toBe(false)
      expect(bytes.includes(SELLER.documentNumber)).toBe(false)
      expect(bytes.includes(SELLER_ADDRESS.complement)).toBe(false)
      // Bound to its document and its organization: it opens with them, and only with them
      const aad = fiscalDocumentReceiverAad(ctx.orgA.id, row.id)
      expect(() => app.get(CredentialCipher).open(row.receiverEncrypted)).toThrow()
      expect(app.get(CredentialCipher).open(row.receiverEncrypted, aad)).toMatchObject({
        name: SELLER.name,
        taxId: SELLER.documentNumber,
        documentType: SELLER.documentType,
        address: SELLER_ADDRESS
      })
      expect(JSON.stringify(made.body)).not.toContain(SELLER.documentNumber)
      expect(JSON.stringify(made.body)).not.toContain(SELLER_ADDRESS.complement)

      // The audit row names the record and nothing of the person
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_PURCHASE_INVOICE_ISSUED,
        resourceId: body.data.id
      })
      expect(entry?.metadata).toEqual({ purchaseId })
      const trail = JSON.stringify(entry)
      for (const secret of [SELLER.name, SELLER.documentNumber, SELLER_ADDRESS.complement]) {
        expect(trail).not.toContain(secret)
      }
    })

    it('sends the provider the withholding, the payment after it, the kind of each line and the seller, and is accepted', async () => {
      const purchaseId = await record({
        lines: [
          { description: 'baskets', kind: 'goods', amountCents: 10_000 },
          { description: 'delivery', kind: 'service', amountCents: 10_000 }
        ]
      })
      const made = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(made.status).toBe(CREATED)
      const id = (made.body as DocumentBody).data.id
      const provider = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
      expect(provider).toBeDefined()
      const build = jest.spyOn(provider as NonNullable<typeof provider>, 'build')
      await documents.submit(ctx.orgA.id, id)
      expect(build).toHaveBeenCalledTimes(1)
      const input = build.mock.calls[0]?.[0]
      expect(input).toMatchObject({
        kind: FiscalDocumentKind.PURCHASE,
        totalCents: 20_000,
        taxCents: 0,
        // Ten per cent of the one service of 10 000, and what is paid is the total after it
        withheldIncomeTaxCents: 1_000,
        receiver: {
          name: SELLER.name,
          taxId: SELLER.documentNumber,
          documentType: SELLER.documentType,
          address: SELLER_ADDRESS
        }
      })
      expect(input?.payments.reduce((sum, payment) => sum + payment.amountCents, 0)).toBe(19_000)
      expect(input?.lines.map(line => line.itemKind)).toEqual(['goods', 'service'])
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(row.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(row.orderId).toBeNull()
    })

    it('is asked twice in the same store and answers the same document, made once', async () => {
      const purchaseId = await record()
      const first = await issue(ctx.adminA, ctx.storeA, purchaseId)
      const again = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(first.status).toBe(CREATED)
      expect(again.status).toBe(CREATED)
      expect((again.body as DocumentBody).data.id).toBe((first.body as DocumentBody).data.id)
      expect(await countOf(purchaseId)).toBe(1)
    })

    it('makes one document when two requests race for the same record', async () => {
      const purchaseId = await record()
      const answers = await Promise.all([
        issue(ctx.adminA, ctx.storeA, purchaseId),
        issue(ctx.adminA, ctx.storeA, purchaseId)
      ])
      expect(answers.map(answer => answer.status)).toEqual([CREATED, CREATED])
      expect((answers[0]?.body as DocumentBody).data.id).toBe(
        (answers[1]?.body as DocumentBody).data.id
      )
      expect(await countOf(purchaseId)).toBe(1)
    })

    it('answers the conflict, not a raw error, when the second look meets the unique index too', async () => {
      const purchaseId = await record()
      const violation = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      const inTx = jest
        .spyOn(documents as unknown as { inTx: () => Promise<never> }, 'inTx')
        .mockRejectedValue(violation)
      const refused = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(inTx).toHaveBeenCalledTimes(2)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.reason).toBe(
        FiscalConflictReasons.PURCHASE_ALREADY_INVOICED
      )
    })

    it('refuses a record that already carries the seal and the code of an invoice made elsewhere, and makes nothing', async () => {
      const purchaseId = await record({
        documentSeries: '2026A1B2C3D4E5F60718293A4B5C6D7E8F901234',
        generationCode: randomUUID()
      })
      const refused = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.reason).toBe(
        FiscalConflictReasons.PURCHASE_ALREADY_DOCUMENTED
      )
      expect(await countOf(purchaseId)).toBe(0)
    })

    it('refuses what the body does not carry right: no address, a field it does not know, a figure for the withholding', async () => {
      const purchaseId = await record()
      for (const bad of [
        { paymentMethod: 'CASH' },
        { ...ISSUE, incomeTaxWithheldCents: 0 },
        { ...ISSUE, withheldIncomeTaxCents: 0 },
        { ...ISSUE, name: 'Another Name' },
        { ...ISSUE, paymentMethod: 'BARTER' }
      ]) {
        expect((await issue(ctx.adminA, ctx.storeA, purchaseId, bad)).status).toBe(BAD_REQUEST)
      }
      expect(await countOf(purchaseId)).toBe(0)
    })

    it('makes a new invoice for a record whose invoice was voided, and never two live ones', async () => {
      const purchaseId = await record()
      const first = (await issue(ctx.adminA, ctx.storeA, purchaseId)).body as DocumentBody
      // A queued document may be voided by the owner of the data (the guard holds only the decided ones)
      await owner.$executeRawUnsafe(
        `UPDATE fiscal_documents SET status = 'voided', voided_at = now(), void_reason = 'test' WHERE id = $1`,
        first.data.id
      )
      const second = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(second.status).toBe(CREATED)
      expect((second.body as DocumentBody).data.id).not.toBe(first.data.id)
      expect(await countOf(purchaseId)).toBe(2)
    })
  })

  // The seller of the invoice is the record's: the annex 5 reads the record, so the document may never say another name, kind or number
  describe('the seller of a queued invoice', () => {
    const patch = (id: string, body: Record<string, unknown>) =>
      asAdminA().patch(ApiRoutes.fiscal.documents.receiver(id)).send(body)
    const queued = async () => {
      const made = (await issue(ctx.adminA, ctx.storeA, await record())).body as DocumentBody
      return made.data.id
    }
    const storedBytes = async (id: string) =>
      Buffer.from(
        (await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })).receiverEncrypted
      )

    it.each([
      ['name', { name: 'Otra Persona' }],
      ['taxId', { taxId: '06140101011011' }],
      ['documentType', { documentType: '13' }],
      [
        'the three together with the address',
        { name: 'X', taxId: '1', documentType: '2', address: SELLER_ADDRESS }
      ]
    ])(
      'refuses to change the seller (%s) with its reason, and leaves the document as it was',
      async (_label, body) => {
        const id = await queued()
        const before = await storedBytes(id)
        const refused = await patch(id, body)
        expect(refused.status).toBe(CONFLICT)
        expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_SELLER_FIXED)
        expect((await storedBytes(id)).equals(before)).toBe(true)
        const entries = await owner.auditLog.count({
          where: { resourceId: id, action: AuditAction.FISCAL_DOCUMENT_RECEIVER_CHANGED }
        })
        expect(entries).toBe(0)
      }
    )

    it('refuses a change that sends the seller as null as well', async () => {
      const id = await queued()
      const refused = await patch(id, { name: null })
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_SELLER_FIXED)
    })

    it('still changes what the person chose when the invoice was made: the address, the email and the phone', async () => {
      const id = await queued()
      const changed = await patch(id, {
        email: 'nueva@example.com',
        phone: '70001111',
        registrationId: '123456-7',
        economicActivity: '49231',
        taxpayerType: '1',
        address: { ...SELLER_ADDRESS, complement: 'Otra calle 9' }
      })
      expect(changed.status).toBe(OK)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      const stored = app
        .get(CredentialCipher)
        .open(row.receiverEncrypted, fiscalDocumentReceiverAad(ctx.orgA.id, row.id))
      expect(stored).toMatchObject({
        name: SELLER.name,
        email: 'nueva@example.com',
        phone: '70001111',
        registrationId: '123456-7',
        economicActivity: '49231',
        taxpayerType: '1',
        address: { complement: 'Otra calle 9' }
      })
    })

    it('refuses the same seller sent again: the route does not compare, the seller is not edited here', async () => {
      const id = await queued()
      const refused = await patch(id, { name: SELLER.name })
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_SELLER_FIXED)
    })

    describe('when the stored receiver cannot be read', () => {
      const damage = async (id: string): Promise<Buffer> => {
        const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
        const damaged = Buffer.from(row.receiverEncrypted)
        damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1)
        await owner.fiscalDocument.update({
          where: { id },
          data: { receiverEncrypted: new Uint8Array(damaged) }
        })
        return damaged
      }
      const WHOLE = {
        name: 'Otra Persona',
        taxId: '06140101011011',
        registrationId: null,
        email: 'x@example.com',
        phone: null,
        address: SELLER_ADDRESS
      }

      it('refuses a change of the seller first, partial or whole: the guard of the seller comes before the one of the unreadable receiver', async () => {
        const id = await queued()
        const damaged = await damage(id)
        const refused = await patch(id, { name: 'Otra Persona' })
        expect(refused.status).toBe(CONFLICT)
        expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_SELLER_FIXED)
        const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
        expect(Buffer.from(after.receiverEncrypted).equals(damaged)).toBe(true)
        const whole = await patch(id, WHOLE)
        expect(whole.status).toBe(CONFLICT)
        expect(errorOf(whole).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_SELLER_FIXED)
      })

      it('answers the unreadable receiver for a partial change, and drops nothing (the limit of the plan: Step 4B.7c re-seals it)', async () => {
        const id = await queued()
        const damaged = await damage(id)
        const refused = await patch(id, { email: 'solo@example.com' })
        expect(refused.status).toBe(CONFLICT)
        expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.RECEIVER_UNREADABLE)
        const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
        expect(Buffer.from(after.receiverEncrypted).equals(damaged)).toBe(true)
      })
    })
  })

  describe('who can make it and who can see it', () => {
    it('needs both permissions: the fiscal one to issue and the one that opens the record of a natural person', async () => {
      const purchaseId = await record()
      expect((await issue(noPurchases, ctx.storeA, purchaseId)).status).toBe(FORBIDDEN)
      expect((await issue(noFiscal, ctx.storeA, purchaseId)).status).toBe(FORBIDDEN)
      expect(await countOf(purchaseId)).toBe(0)
    })

    it('refuses to issue in a store the person has no permission in, even with the permissions in another one', async () => {
      const purchaseId = await record()
      // onlyA2 is a member of A2 only: the request names store A
      const refused = await issue(onlyA2, ctx.storeA, purchaseId)
      expect([FORBIDDEN, NOT_FOUND]).toContain(refused.status)
      expect(await countOf(purchaseId)).toBe(0)
    })

    it('does not show the record of another organization: not found, nothing made', async () => {
      const purchaseId = await record()
      const refused = await issue(ctx.adminB, ctx.storeB, purchaseId)
      expect(refused.status).toBe(NOT_FOUND)
      expect(await countOf(purchaseId)).toBe(0)
    })

    it('answers the conflict of a record that has an invoice in another store without its id, its store or its content', async () => {
      const purchaseId = await record()
      const inA = await issue(ctx.adminA, ctx.storeA, purchaseId)
      expect(inA.status).toBe(CREATED)
      const documentId = (inA.body as DocumentBody).data.id
      const fromA2 = await issue(both, ctx.storeA2, purchaseId)
      expect(fromA2.status).toBe(CONFLICT)
      expect(errorOf(fromA2).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_ALREADY_INVOICED)
      const text = JSON.stringify(fromA2.body)
      for (const leaked of [documentId, ctx.storeA.id, SELLER.name, SELLER_ADDRESS.complement]) {
        expect(text).not.toContain(leaked)
      }
      expect(await countOf(purchaseId)).toBe(1)
    })

    it('shows the invoice, lists it and opens its detail only to who reaches the store it was issued in', async () => {
      const purchaseId = await record()
      const made = (await issue(ctx.adminA, ctx.storeA, purchaseId)).body as DocumentBody
      const id = made.data.id
      const byId = ApiRoutes.fiscal.documents.byId(id)
      // Who reaches the store sees it, in the list and by id
      expect((await api(app, both, ctx.storeA).get(byId)).status).toBe(OK)
      const listed = await api(app, both, ctx.storeA).get(ApiRoutes.fiscal.documents.list)
      expect(
        (listed.body as { data: { id: string }[] }).data.some(document => document.id === id)
      ).toBe(true)
      // A person of store A2 alone holds the permission there, and a document of A does not exist for them: by id, in the list, in what they
      // may do to it and in the files of its evidence
      const unknown = await api(app, onlyA2, ctx.storeA2).get(
        ApiRoutes.fiscal.documents.byId(randomUUID())
      )
      const hidden = await api(app, onlyA2, ctx.storeA2).get(byId)
      expect(hidden.status).toBe(NOT_FOUND)
      expect(errorOf(hidden)).toEqual(errorOf(unknown))
      const hiddenList = await api(app, onlyA2, ctx.storeA2).get(ApiRoutes.fiscal.documents.list)
      expect(
        (hiddenList.body as { data: { id: string }[] }).data.some(document => document.id === id)
      ).toBe(false)
      for (const attempt of [
        api(app, onlyA2, ctx.storeA2).get(ApiRoutes.fiscal.documents.evidence(id, 'document')),
        api(app, onlyA2, ctx.storeA2).post(ApiRoutes.fiscal.documents.retry(id)).send({}),
        api(app, onlyA2, ctx.storeA2)
          .post(ApiRoutes.fiscal.documents.void(id))
          .send({ reason: 'not theirs' }),
        api(app, onlyA2, ctx.storeA2)
          .patch(ApiRoutes.fiscal.documents.receiver(id))
          .send({ email: 'x@example.com' })
      ]) {
        expect((await attempt).status).toBe(NOT_FOUND)
      }
      // Another organization never
      expect((await api(app, ctx.adminB, ctx.storeB).get(byId)).status).toBe(NOT_FOUND)
      const still = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(still.status).toBe(FiscalDocumentStatus.QUEUED)
      expect(still.attempts).toBe(0)
    })
  })

  describe('what the database holds', () => {
    const base = (purchaseId: string, extra: Record<string, unknown> = {}) => ({
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      orderId: null,
      purchaseId,
      kind: FiscalDocumentKind.PURCHASE,
      sequenceNumber: 1_000_000 + Math.floor(Math.random() * 1_000_000_000),
      documentType: 'pending',
      status: 'queued',
      providerId: 'simulator',
      environment: 'sandbox',
      issuerSnapshot: {},
      linesSnapshot: { lines: [] },
      receiverEncrypted: unopenableSealed('fixture'),
      totalCents: 1,
      taxCents: 0,
      ...extra
    })

    it('holds at most one live purchase document per record (the partial unique index), and leaves room after a voided one', async () => {
      const purchaseId = await record()
      const first = await owner.fiscalDocument.create({ data: base(purchaseId) })
      await expect(owner.fiscalDocument.create({ data: base(purchaseId) })).rejects.toThrow(
        /uq_fiscal_documents_live_purchase|Unique constraint/
      )
      expect(await countOf(purchaseId)).toBe(1)
      expect(first.id).toBeDefined()
    })

    it('never repeats the number of a series or the sequence of the organization for a document with no order', async () => {
      const one = await record()
      const two = await record()
      const sequenceNumber = 1_100_000 + Math.floor(Math.random() * 1_000_000_000)
      await owner.fiscalDocument.create({
        data: base(one, { sequenceNumber, correlative: 7, correlativeScopeKey: `scope-${prefix}` })
      })
      await expect(
        owner.fiscalDocument.create({ data: base(two, { sequenceNumber }) })
      ).rejects.toThrow(/Unique constraint/)
      await expect(
        owner.fiscalDocument.create({
          data: base(two, { correlative: 7, correlativeScopeKey: `scope-${prefix}` })
        })
      ).rejects.toThrow(/Unique constraint/)
    })

    it('ties the order to the kind: a purchase document names no order and every other kind names one', async () => {
      const purchaseId = await record()
      const order = await createOrder(owner, { storeId: ctx.storeA.id })
      await expect(
        owner.fiscalDocument.create({ data: base(purchaseId, { orderId: order.id }) })
      ).rejects.toThrow(/chk_fiscal_documents_order_or_purchase|violates check constraint/)
      await expect(
        owner.fiscalDocument.create({
          data: base(purchaseId, { kind: FiscalDocumentKind.SALE, purchaseId: null })
        })
      ).rejects.toThrow(/chk_fiscal_documents_order_or_purchase|violates check constraint|order/)
      await expect(
        owner.fiscalDocument.create({ data: base(purchaseId, { purchaseId: null }) })
      ).rejects.toThrow(/chk_fiscal_documents_purchase_link|violates check constraint/)
    })

    it('keeps a purchase document in a store of its own organization and a record of its own organization', async () => {
      const purchaseId = await record()
      await expect(
        owner.fiscalDocument.create({ data: base(purchaseId, { storeId: ctx.storeB.id }) })
      ).rejects.toThrow(/belongs to its organization/)
      const foreign = await api(app, ctx.adminB, ctx.storeB)
        .post(ApiRoutes.excludedSubjectPurchases.create)
        .send({
          idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
          purchasedOn: new Date().toISOString().slice(0, 10),
          seller: SELLER,
          ...CLASSIFICATION,
          lines: [{ description: 'transport', kind: 'service', amountCents: 1_000 }]
        })
      expect(foreign.status).toBe(CREATED)
      await expect(
        owner.fiscalDocument.create({
          data: base((foreign.body as { id: string }).id)
        })
      ).rejects.toThrow(/foreign key|Foreign key/)
    })

    it('never changes the record a document was made for, in any state', async () => {
      const purchaseId = await record()
      const other = await record()
      const made = (await issue(ctx.adminA, ctx.storeA, purchaseId)).body as DocumentBody
      await expect(
        owner.$executeRawUnsafe(
          `UPDATE fiscal_documents SET purchase_id = $2 WHERE id = $1`,
          made.data.id,
          other
        )
      ).rejects.toThrow(/does not change/)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: made.data.id } })
      expect(row.purchaseId).toBe(purchaseId)
    })

    it('freezes an accepted purchase document like any other, and the record that has one cannot be removed', async () => {
      const purchaseId = await record()
      const made = (await issue(ctx.adminA, ctx.storeA, purchaseId)).body as DocumentBody
      await documents.submit(ctx.orgA.id, made.data.id)
      await expect(
        owner.$executeRawUnsafe(
          `UPDATE fiscal_documents SET total_cents = 1 WHERE id = $1`,
          made.data.id
        )
      ).rejects.toThrow(/immutable/)
      await expect(
        owner.$executeRawUnsafe(`DELETE FROM excluded_subject_purchases WHERE id = $1`, purchaseId)
      ).rejects.toThrow()
    })
  })

  describe('what is not done for it', () => {
    it('is never delivered by the system and is never missing a delivery: it has no customer', async () => {
      const purchaseId = await record()
      const made = (await issue(ctx.adminA, ctx.storeA, purchaseId)).body as DocumentBody
      await documents.submit(ctx.orgA.id, made.data.id)
      const handed = await asAdminA()
        .post(ApiRoutes.fiscal.documents.delivery(made.data.id))
        .send({ subject: 'document', means: 'paper' })
      expect(handed.status).toBe(CONFLICT)
      expect(errorOf(handed).metadata?.reason).toBe(FiscalConflictReasons.DELIVERY_NOT_OWED)
      expect(await owner.fiscalDelivery.count({ where: { documentId: made.data.id } })).toBe(0)
    })
  })
})
