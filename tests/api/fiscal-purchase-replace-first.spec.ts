import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { RoleNames } from '@platform/core/auth'
import { CredentialCipher, fiscalDocumentReceiverAad } from '@platform/core/crypto'
import { DatabaseNull } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  FiscalConflictReasons,
  FiscalConsultState,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn,
  FiscalSubmitOutcome,
  FiscalVoidKind
} from '@platform/core/domain'
import {
  FISCAL_PROVIDERS,
  FiscalDocumentsService,
  FiscalProviderRegistry
} from '@platform/fiscal/runtime'
import type { FiscalDocumentProvider } from '@platform/fiscal/sdk'
import { SIMULATOR_PROVIDER_ID, simulatorProvider } from '@platform/fiscal/simulator'

import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { createActor, seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { eraseSellerByHand } from '../helpers/seller-erase'

const OK = 200
const CREATED = 201
const CONFLICT = 409
const NOT_FOUND = 404
const ASKS_PROVIDER_ID = 'replace-first-purchase-test'
const SECRET = 'not-a-real-signing-key-1234567890'
const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const SELLER_ADDRESS = { department: '06', municipality: '14', complement: 'Calle Privada 77' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const ISSUE = { address: SELLER_ADDRESS, email: 'vendedora@example.com', paymentMethod: 'CASH' }

// The simulator with a manifest that says its authority asks for the replacement before an invalidation (what a real provider declares)
function asksProvider(): FiscalDocumentProvider {
  const base = simulatorProvider()
  return Object.create(base, {
    id: { value: ASKS_PROVIDER_ID, enumerable: true },
    manifest: {
      enumerable: true,
      value: {
        ...base.manifest,
        voidInputs: {
          kinds: [FiscalVoidKind.CORRECTION, FiscalVoidKind.RESCISSION],
          requiresParties: false,
          kindsWithReplacement: [FiscalVoidKind.CORRECTION]
        }
      }
    }
  }) as FiscalDocumentProvider
}

// The invoice of an excluded subject (14) replaced BEFORE it is invalidated (D20c, the camino oficial of types 1 and 3 of CAT-024): the record
// has two live invoices for a while, the original and its substitute, and the database keeps it to those two.
describe('The invoice of an excluded subject replaced before its invalidation', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], builder =>
      builder.overrideProvider(FISCAL_PROVIDERS).useValue([simulatorProvider(), asksProvider()])
    )
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const asAdminA = () => api(app, ctx.adminA, ctx.storeA)
  const putIssuer = (providerId: string) =>
    asAdminA()
      .put(ApiRoutes.fiscal.issuer)
      .send({
        providerId,
        legalName: 'Replace Purchase Issuer',
        taxId: 'ISSUER-TAX-ID',
        address: { line1: 'Calle 1', city: 'Ciudad' },
        environment: FiscalEnvironment.SANDBOX,
        issueOn: FiscalIssueOn.DELIVERED,
        credentials: { signingKey: SECRET }
      })
  const row = (id: string) => owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
  const replaceOf = (id: string) => asAdminA().post(ApiRoutes.fiscal.documents.replace(id))
  const reasonOf = (answer: { body: unknown }): string | undefined =>
    (answer.body as { error?: { metadata?: { reason?: string } } }).error?.metadata?.reason

  // A record of the organization A, with no invoice yet
  async function recorded(): Promise<string> {
    const record = await asAdminA()
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
      })
    expect(record.status).toBe(CREATED)
    return (record.body as { id: string }).id
  }
  // A record of the organization A with its invoice made (queued)
  async function invoiced(): Promise<{ purchaseId: string; documentId: string }> {
    const purchaseId = await recorded()
    const made = await asAdminA()
      .post(ApiRoutes.excludedSubjectPurchases.invoice(purchaseId))
      .send(ISSUE)
    expect(made.status).toBe(CREATED)
    return { purchaseId, documentId: (made.body as { data: { id: string } }).data.id }
  }
  const accepted = async () => {
    const made = await invoiced()
    await documents.submit(ctx.orgA.id, made.documentId)
    return made
  }

  describe('when the provider asks for the replacement before an invalidation', () => {
    beforeAll(async () => {
      expect((await putIssuer(ASKS_PROVIDER_ID)).status).toBe(OK)
    })

    it('makes the substitute of an accepted invoice: the same record, store, seller and figures, naming it, with the original left accepted', async () => {
      const original = await accepted()
      const answer = await replaceOf(original.documentId)
      expect(answer.status).toBe(OK)
      const view = (answer.body as { data: { id: string; status: string } }).data
      expect(view.status).toBe(FiscalDocumentStatus.QUEUED)
      const fresh = await row(view.id)
      const old = await row(original.documentId)
      expect(fresh).toMatchObject({
        kind: FiscalDocumentKind.PURCHASE,
        purchaseId: original.purchaseId,
        orderId: null,
        storeId: old.storeId,
        replacesDocumentId: old.id,
        totalCents: old.totalCents,
        taxCents: 0
      })
      expect(fresh.sequenceNumber).toBeGreaterThan(old.sequenceNumber)
      expect(fresh.linesSnapshot).toEqual(old.linesSnapshot)
      // The sealed seller is carried over: the same content, sealed again against the NEW row (the bytes of the original do not open there),
      // and in no column of the clear nor in the answer
      const cipher = app.get(CredentialCipher)
      const oldAad = fiscalDocumentReceiverAad(old.organizationId, old.id)
      const freshAad = fiscalDocumentReceiverAad(fresh.organizationId, fresh.id)
      expect(Buffer.from(fresh.receiverEncrypted).equals(Buffer.from(old.receiverEncrypted))).toBe(
        false
      )
      expect(cipher.open(fresh.receiverEncrypted, freshAad)).toEqual(
        cipher.open(old.receiverEncrypted, oldAad)
      )
      expect(() => cipher.open(fresh.receiverEncrypted, oldAad)).toThrow()
      expect(() => cipher.open(old.receiverEncrypted, freshAad)).toThrow()
      expect(JSON.stringify(answer.body)).not.toContain(SELLER.documentNumber)
      expect(JSON.stringify(answer.body)).not.toContain(SELLER_ADDRESS.complement)
      expect(old.status).toBe(FiscalDocumentStatus.ACCEPTED)
      // The audit row names the two documents and nothing of the person
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_DOCUMENT_REPLACED,
        resourceId: view.id
      })
      expect(entry?.metadata).toEqual({ replaces: original.documentId })
      for (const secret of [SELLER.name, SELLER.documentNumber, SELLER_ADDRESS.complement]) {
        expect(JSON.stringify(entry)).not.toContain(secret)
      }
    })

    it('says the invoice was already replaced the second time, and from two requests at once', async () => {
      const original = await accepted()
      expect((await replaceOf(original.documentId)).status).toBe(OK)
      const again = await replaceOf(original.documentId)
      expect(again.status).toBe(CONFLICT)
      expect(reasonOf(again)).toBe(FiscalConflictReasons.ALREADY_REPLACED)
      const other = await accepted()
      const both = await Promise.all([replaceOf(other.documentId), replaceOf(other.documentId)])
      expect(both.map(answer => answer.status).sort()).toEqual([OK, CONFLICT])
      expect(
        await owner.fiscalDocument.count({ where: { replacesDocumentId: other.documentId } })
      ).toBe(1)
    })

    it('refuses to invoice a purchase whose seller was erased, with its own reason, and makes no document', async () => {
      const purchaseId = await recorded()
      await eraseSellerByHand(purchaseId)
      const answer = await asAdminA()
        .post(ApiRoutes.excludedSubjectPurchases.invoice(purchaseId))
        .send(ISSUE)
      expect(answer.status).toBe(CONFLICT)
      expect(reasonOf(answer)).toBe(FiscalConflictReasons.PURCHASE_SELLER_ERASED)
      expect(await owner.fiscalDocument.count({ where: { purchaseId } })).toBe(0)
    })

    it('shows a purchase whose seller was erased with no mask, and never opens its empty seal', async () => {
      const purchaseId = await recorded()
      await eraseSellerByHand(purchaseId)
      const cipher = app.get(CredentialCipher)
      const opened = jest.spyOn(cipher, 'openRotating')
      try {
        const answer = await asAdminA().get(ApiRoutes.excludedSubjectPurchases.byId(purchaseId))
        expect(answer.status).toBe(OK)
        const seller = (
          answer.body as { seller: { nameMasked: string | null; documentMasked: string | null } }
        ).seller
        expect(seller.nameMasked).toBeNull()
        expect(seller.documentMasked).toBeNull()
        // An empty seal is not a damaged one: it is not even tried (a try would be logged as an error)
        expect(opened).not.toHaveBeenCalled()
      } finally {
        opened.mockRestore()
      }
    })

    it('refuses to replace the invoice of a purchase whose seller was erased after the retention, and makes nothing', async () => {
      const original = await accepted()
      // What the erasure leaves (the function of the nightly run does it for a seller of old records): done by hand, with the guard off for this alone
      await eraseSellerByHand(original.purchaseId)
      const answer = await replaceOf(original.documentId)
      expect(answer.status).toBe(CONFLICT)
      expect(reasonOf(answer)).toBe(FiscalConflictReasons.PURCHASE_SELLER_ERASED)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: original.purchaseId } })).toBe(
        1
      )
    })

    it('refuses an invoice the authority does not have yet, and makes nothing', async () => {
      const queued = await invoiced()
      const answer = await replaceOf(queued.documentId)
      expect(answer.status).toBe(CONFLICT)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: queued.purchaseId } })).toBe(1)
    })

    it('refuses while an invalidation of the original is on its way, and makes nothing', async () => {
      const original = await accepted()
      await owner.fiscalDocument.update({
        where: { id: original.documentId },
        data: { voidClaimKey: 'claim-in-flight', voidClaimUntil: new Date(Date.now() + 60_000) }
      })
      const answer = await replaceOf(original.documentId)
      expect(answer.status).toBe(CONFLICT)
      expect(reasonOf(answer)).toBe(FiscalConflictReasons.VOID_IN_PROGRESS)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: original.purchaseId } })).toBe(
        1
      )
    })

    it('refuses while the event of an invalidation of the original was made, even with no claim held', async () => {
      const original = await accepted()
      await owner.fiscalDocument.update({
        where: { id: original.documentId },
        data: { voidEventCode: randomUUID().toUpperCase(), voidEventAt: new Date() }
      })
      const answer = await replaceOf(original.documentId)
      expect(answer.status).toBe(CONFLICT)
      expect(reasonOf(answer)).toBe(FiscalConflictReasons.VOID_IN_PROGRESS)
    })

    it('refuses when the issuer changed since the invoice was made, and makes nothing', async () => {
      const original = await accepted()
      await owner.fiscalIssuer.update({
        where: { organizationId: ctx.orgA.id },
        data: { legalName: 'Another legal name' }
      })
      try {
        const answer = await replaceOf(original.documentId)
        expect(answer.status).toBe(CONFLICT)
        expect(
          await owner.fiscalDocument.count({ where: { purchaseId: original.purchaseId } })
        ).toBe(1)
      } finally {
        await owner.fiscalIssuer.update({
          where: { organizationId: ctx.orgA.id },
          data: { legalName: 'Replace Purchase Issuer' }
        })
      }
    })

    it('does not exist for who reaches only another store of the organization, and puts the audit row in the store of the invoice', async () => {
      const original = await accepted()
      const elsewhere = await createActor(owner, app, {
        prefix,
        name: `elsewhere${randomUUID().slice(0, 6)}`,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA2.id,
        roleId: ctx.roleIds[RoleNames.ADMIN]
      })
      const refused = await api(app, elsewhere, ctx.storeA2).post(
        ApiRoutes.fiscal.documents.replace(original.documentId)
      )
      expect(refused.status).toBe(NOT_FOUND)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: original.purchaseId } })).toBe(
        1
      )
      const made = await replaceOf(original.documentId)
      const id = (made.body as { data: { id: string } }).data.id
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_DOCUMENT_REPLACED,
        resourceId: id
      })
      expect(entry?.storeId).toBe(ctx.storeA.id)
    })

    it('does not replace a substitute, whether or not its original was invalidated', async () => {
      const original = await accepted()
      const made = ((await replaceOf(original.documentId)).body as { data: { id: string } }).data.id
      await documents.submit(ctx.orgA.id, made)
      const third = await replaceOf(made)
      expect(third.status).toBe(CONFLICT)
      expect(reasonOf(third)).toBe(FiscalConflictReasons.REPLACE_FIRST_UNAVAILABLE)
      expect(await owner.fiscalDocument.count({ where: { replacesDocumentId: made } })).toBe(0)
    })

    it('replaces the original again once its refused substitute is given up, and not before (a document is replaced once, the one given up replaced nothing)', async () => {
      const original = await accepted()
      const first = ((await replaceOf(original.documentId)).body as { data: { id: string } }).data
        .id
      const provider = app.get(FiscalProviderRegistry).find(ASKS_PROVIDER_ID)
      if (provider === undefined) throw new Error('the provider of the test is not registered')
      jest
        .spyOn(provider, 'submit')
        .mockResolvedValueOnce({ outcome: FiscalSubmitOutcome.REJECTED, reason: 'schema_invalid' })
      await documents.submit(ctx.orgA.id, first)
      expect((await row(first)).status).toBe(FiscalDocumentStatus.REJECTED)
      // Refused and not given up: the original already has a substitute
      const early = await replaceOf(original.documentId)
      expect(early.status).toBe(CONFLICT)
      expect(reasonOf(early)).toBe(FiscalConflictReasons.ALREADY_REPLACED)
      await owner.fiscalDocument.update({
        where: { id: first },
        data: { rejectedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) }
      })
      jest.spyOn(provider, 'consult').mockResolvedValue({ state: FiscalConsultState.NOT_FOUND })
      const gaveUp = await asAdminA().post(ApiRoutes.fiscal.documents.abandon(first)).send({})
      expect(gaveUp.status).toBe(OK)
      jest.restoreAllMocks()
      const second = await replaceOf(original.documentId)
      expect(second.status).toBe(OK)
      expect(
        await owner.fiscalDocument.count({ where: { replacesDocumentId: original.documentId } })
      ).toBe(2)
    })

    it('lets the original be invalidated naming the substitute once it is accepted, and the substitute stays the live invoice of the record', async () => {
      const original = await accepted()
      const made = ((await replaceOf(original.documentId)).body as { data: { id: string } }).data.id
      await documents.submit(ctx.orgA.id, made)
      const voided = await asAdminA()
        .post(ApiRoutes.fiscal.documents.void(original.documentId))
        .send({
          reason: 'wrong seller address',
          kind: FiscalVoidKind.CORRECTION,
          replacementDocumentId: made
        })
      expect(voided.status).toBe(OK)
      expect((await row(original.documentId)).status).toBe(FiscalDocumentStatus.VOIDED)
      expect((await row(made)).status).toBe(FiscalDocumentStatus.ACCEPTED)
      const live = await owner.fiscalDocument.findMany({
        where: {
          purchaseId: original.purchaseId,
          kind: FiscalDocumentKind.PURCHASE,
          status: { not: FiscalDocumentStatus.VOIDED }
        },
        select: { id: true }
      })
      expect(live.map(document => document.id)).toEqual([made])
    })

    it('keeps the record to one live original and one live substitute, and a substitute to the same record, in the database', async () => {
      const original = await accepted()
      const mine = await row(original.documentId)
      const copy = (over: Record<string, unknown>) =>
        owner.fiscalDocument.create({
          data: {
            ...mine,
            id: randomUUID(),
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
      // The first substitute of the original is allowed (the copy is accepted, as a decided one); each of the other rows is refused by the index
      // or the trigger that says it, by name
      await expect(copy({})).rejects.toThrow(/uq_fiscal_documents_live_purchase\b(?!_)/)
      const first = await copy({ replacesDocumentId: mine.id })
      await expect(copy({ replacesDocumentId: mine.id })).rejects.toThrow(
        /uq_fiscal_documents_replaces/
      )
      // A substitute of the substitute: only the index of the live substitutes says no
      await expect(copy({ replacesDocumentId: first.id })).rejects.toThrow(
        /uq_fiscal_documents_live_purchase_replacement/
      )
      // A substitute of an invoice of ANOTHER record is refused by the trigger of scope
      const other = await accepted()
      await expect(
        copy({ replacesDocumentId: other.documentId, purchaseId: original.purchaseId })
      ).rejects.toThrow(/same purchase/)
      // An invoice that replaces nothing is not made while a substitute is alive, even when the original is voided
      await owner.fiscalDocument.update({
        where: { id: mine.id },
        data: { status: FiscalDocumentStatus.VOIDED, voidedAt: new Date(), voidReason: 'fixture' }
      })
      await expect(copy({ status: FiscalDocumentStatus.QUEUED })).rejects.toThrow(
        /substitute of the same purchase is alive/
      )
    })
  })

  describe('when the provider does not ask for it', () => {
    beforeAll(async () => {
      expect((await putIssuer(SIMULATOR_PROVIDER_ID)).status).toBe(OK)
    })

    it('says the replacement first is not available and makes nothing', async () => {
      const original = await accepted()
      const answer = await replaceOf(original.documentId)
      expect(answer.status).toBe(CONFLICT)
      expect(reasonOf(answer)).toBe(FiscalConflictReasons.REPLACE_FIRST_UNAVAILABLE)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: original.purchaseId } })).toBe(
        1
      )
    })
  })
})
