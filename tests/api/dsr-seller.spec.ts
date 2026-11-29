import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions, RoleNames } from '@platform/core/auth'
import {
  SELLER_INDEX_KEY,
  type SellerIndexKey,
  sellerDocumentHash
} from '@platform/core/compliance'
import { CredentialCipher, SealedPurposes, sealedAad } from '@platform/core/crypto'
import { connectionUrls, DatabaseRoles, type OwnerClient } from '@platform/core/database-testing'
import {
  DAY_MS,
  DsrSellerDecisionReasons,
  DsrStatus,
  DsrType,
  retentionEndsOn
} from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'

import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { createActor, seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { emailsOf } from '../helpers/email'
import { type Actor, api } from '../helpers/http'

const OK = 200
const CREATED = 201
const BAD_REQUEST = 400
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409

const PROOF = 'Identity card seen by the accountant on 2026-11-28, original document'
const REASON = DsrSellerDecisionReasons.IDENTITY_VERIFIED
const NUMBER = '01234567-8'
const NUMBER_DIGITS = '012345678'
const DOCUMENT_TYPE = '13'

interface ErrorBody {
  error?: { code?: string; metadata?: Record<string, unknown> }
}
interface RequestBody {
  id: string
  status: string
  purchaseIds: string[]
  approvals: { userId: string }[]
  retainedRecordsSummary: {
    legalBasis: string
    inference: boolean
    purchases: number
    documents: number
    retentionEndsOn: string
  } | null
}

// DSR-seller PR 2a: the request for the data of the seller of a purchase from an excluded subject, through the real app and the real database. What
// is proved: the seller is found by the blind index (all stores of the organization, never another organization with the same document); the number
// never reaches the row, the audit log or the answer; an incomplete index refuses the request; an unreadable seller is settled with a trace; the
// opener is not the approver; the closing says what is kept and why, marked as an inference; no mail is queued; the per-store tables refuse a
// request of the wrong scope.
describe('The data requests of the seller of a purchase from an excluded subject', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let indexKey: SellerIndexKey
  let secondAdmin: Actor
  let purchasesOnly: Actor
  let reviewOnly: Actor
  let fiscalAndReview: Actor

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    indexKey = app.get<SellerIndexKey>(SELLER_INDEX_KEY, { strict: false })
    secondAdmin = await createActor(owner, app, {
      prefix,
      name: 'secondAdminSeller',
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    const common = { prefix, organizationId: ctx.orgA.id, storeId: ctx.storeA.id }
    purchasesOnly = await actorWithPermissions(owner, app, {
      ...common,
      name: 'purchasesOnlySeller',
      permissions: [Permissions.FINANCE_MANAGE_PURCHASES]
    })
    reviewOnly = await actorWithPermissions(owner, app, {
      ...common,
      name: 'reviewOnlySeller',
      permissions: [Permissions.CUSTOMERS_DSR_REVIEW]
    })
    fiscalAndReview = await actorWithPermissions(owner, app, {
      ...common,
      name: 'fiscalAndReviewSeller',
      permissions: [Permissions.FISCAL_MANAGE, Permissions.CUSTOMERS_DSR_REVIEW]
    })
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  beforeEach(() => {
    emailsOf(app).clear()
  })

  const asAdmin = () => api(app, ctx.adminA, ctx.storeA)
  const codeOf = (body: unknown): string | undefined => (body as ErrorBody).error?.code
  const bodyOf = (documentNumber = NUMBER) => ({
    documentType: DOCUMENT_TYPE,
    documentNumber,
    identityProof: PROOF
  })
  const open = (actor: Actor = ctx.adminA, body: object = bodyOf()) =>
    api(app, actor, ctx.storeA).post(ApiRoutes.compliance.dsrSeller).send(body)

  // A purchase of the organization with its one concept, written as the owner (one statement: the total is checked at the commit)
  async function purchaseOf(
    organizationId: string,
    options: { number?: string; hash?: string | null; purchasedOn?: string } = {}
  ): Promise<string> {
    const id = randomUUID()
    const hash =
      options.hash === undefined
        ? sellerDocumentHash(organizationId, DOCUMENT_TYPE, options.number ?? NUMBER, indexKey)
        : options.hash
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
        VALUES (${id}, ${organizationId}, ${`seller-${id}`}, ${options.purchasedOn ?? '2026-11-01'}::date, ${DOCUMENT_TYPE}, decode('01' || repeat('00', 40), 'hex'), ${hash}, 1000, 0, 100, '1', '2', '2', '1', 'seller-suite')
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'service', 'service', 1000 FROM header`
    return id
  }
  const flag = (organizationId: string, purchaseId: string) =>
    owner.$executeRaw`
      INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
      VALUES (${organizationId}, ${purchaseId}, 'key_mismatch')`

  // A fresh seller (a number of its own) with two purchases in two stores' worth of history, so each case starts from an index that is complete
  async function freshSeller(): Promise<{ number: string; ids: string[] }> {
    const number = String(randomUUID().replace(/\D/g, '').slice(0, 9)).padEnd(9, '7')
    return {
      number,
      ids: [await purchaseOf(ctx.orgA.id, { number }), await purchaseOf(ctx.orgA.id, { number })]
    }
  }

  describe('opening a request', () => {
    it('finds every purchase of the seller in the organization, keeps a hash and ids and never the number, and queues no mail', async () => {
      const seller = await freshSeller()
      const other = await purchaseOf(ctx.orgA.id, { number: '999000111' })
      const response = await open(ctx.adminA, bodyOf(seller.number))
      expect(response.status).toBe(CREATED)
      const view = response.body as RequestBody
      expect(view.status).toBe(DsrStatus.MANUAL_REVIEW)
      expect([...view.purchaseIds].sort()).toEqual([...seller.ids].sort())
      expect(view.purchaseIds).not.toContain(other)
      // The answer holds neither the number, nor the hash, nor the proof
      expect(JSON.stringify(response.body)).not.toContain(seller.number)
      expect(JSON.stringify(response.body)).not.toContain(PROOF)
      expect(JSON.stringify(response.body)).not.toMatch(/s[0-9a-f]{8}:[0-9a-f]{64}/)

      const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id: view.id } })
      expect(row.storeId).toBeNull()
      expect(row.type).toBe(DsrType.EXCLUDED_SUBJECT_SELLER)
      expect(row.organizationId).toBe(ctx.orgA.id)
      expect(row.requestedBy).toBe(ctx.adminA.id)
      expect(row.sellerDocumentHash).toBe(
        sellerDocumentHash(ctx.orgA.id, DOCUMENT_TYPE, seller.number, indexKey)
      )
      expect(row.notifyToEncrypted).toBeNull()
      // The proof is sealed: the column holds no readable text, and it opens to what the reviewer wrote
      expect(Buffer.from(row.sellerIdentityProofSealed ?? []).toString('utf8')).not.toContain(PROOF)
      const cipher = app.get(CredentialCipher, { strict: false })
      expect(
        cipher.openRotating(
          row.sellerIdentityProofSealed ?? new Uint8Array(),
          sealedAad(SealedPurposes.DSR_SELLER_PROOF, ctx.orgA.id, view.id)
        ).credentials
      ).toEqual({
        proof: PROOF
      })

      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_SELLER_REQUESTED,
        resourceId: view.id
      })
      expect(entry?.metadata).toEqual({ purchases: 2, indexGaps: 0 })
      const trail = JSON.stringify(
        await owner.auditLog.findMany({ where: { organizationId: ctx.orgA.id } })
      )
      expect(trail).not.toContain(seller.number)
      expect(trail).not.toContain(PROOF)
      expect(emailsOf(app).jobs).toHaveLength(0)
    })

    it('reads the same seller written with hyphens, spaces and another case', async () => {
      const written = 'ab123456-7'
      const first = await purchaseOf(ctx.orgA.id, { number: written })
      const second = await purchaseOf(ctx.orgA.id, { number: 'AB1234567' })
      for (const spelled of ['AB 123456 7', 'ab-1234567', ' Ab1234567 ']) {
        const response = await open(ctx.adminA, bodyOf(spelled))
        expect(response.status).toBe(CREATED)
        expect([...(response.body as RequestBody).purchaseIds].sort()).toEqual(
          [first, second].sort()
        )
        // One open request per seller: the next spelling is the same seller
        await api(app, ctx.adminA, ctx.storeA)
          .post(ApiRoutes.compliance.dsrSellerReject((response.body as RequestBody).id))
          .send({ reason: REASON })
      }
    })

    it('never mixes organizations: the same document in another organization is another seller', async () => {
      const number = '555123456'
      const mine = await purchaseOf(ctx.orgA.id, { number })
      const theirs = await purchaseOf(ctx.orgB.id, { number })
      const response = await open(ctx.adminA, bodyOf(number))
      expect(response.status).toBe(CREATED)
      const ids = (response.body as RequestBody).purchaseIds
      expect(ids).toEqual([mine])
      expect(ids).not.toContain(theirs)
    })

    it('answers "no such seller" only to a caller with the permissions of the route, audits it with no data and creates nothing', async () => {
      const before = await owner.dataSubjectRequest.count({
        where: { organizationId: ctx.orgA.id }
      })
      const response = await open(ctx.adminA, bodyOf('888000999'))
      expect(response.status).toBe(NOT_FOUND)
      expect(codeOf(response.body)).toBe(ErrorCodes.DSR_SELLER_NOT_FOUND)
      expect(await owner.dataSubjectRequest.count({ where: { organizationId: ctx.orgA.id } })).toBe(
        before
      )
      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_SELLER_LOOKUP_EMPTY,
        organizationId: ctx.orgA.id
      })
      expect(entries.length).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(entries)).not.toContain('888000999')
      // A person with half of the permissions learns nothing: the same 403 whether the seller exists or not
      const known = await freshSeller()
      for (const actor of [purchasesOnly, reviewOnly]) {
        const unknown = await open(actor, bodyOf('888000998'))
        const exists = await open(actor, bodyOf(known.number))
        expect(unknown.status).toBe(FORBIDDEN)
        expect(exists.status).toBe(FORBIDDEN)
        // The same answer, whatever the seller: only the id of the request differs
        const bare = (body: unknown): unknown => ({ ...(body as object), correlationId: undefined })
        expect(bare(exists.body)).toEqual(bare(unknown.body))
      }
    })

    it('refuses a second open request for the same seller', async () => {
      const seller = await freshSeller()
      expect((await open(ctx.adminA, bodyOf(seller.number))).status).toBe(CREATED)
      const again = await open(secondAdmin, bodyOf(seller.number))
      expect(again.status).toBe(CONFLICT)
    })

    it('takes the document in the body only: an unknown field, a number in the query and a number that is too long are refused', async () => {
      expect((await open(ctx.adminA, { ...bodyOf(), organizationId: ctx.orgB.id })).status).toBe(
        BAD_REQUEST
      )
      expect((await open(ctx.adminA, { ...bodyOf(), name: 'Ana' })).status).toBe(BAD_REQUEST)
      expect((await open(ctx.adminA, bodyOf('9'.repeat(40)))).status).toBe(BAD_REQUEST)
      // The number is read from the body and from nowhere else: a complete body with the number ALSO in the address is still the body's number
      const seller = await freshSeller()
      const inQuery = await asAdmin()
        .post(`${ApiRoutes.compliance.dsrSeller}?documentNumber=${NUMBER_DIGITS}`)
        .send(bodyOf(seller.number))
      expect(inQuery.status).toBe(CREATED)
      expect((inQuery.body as RequestBody).purchaseIds).toHaveLength(2)
      // and the address alone is not a number: without it in the body the request is refused
      const onlyQuery = await asAdmin()
        .post(`${ApiRoutes.compliance.dsrSeller}?documentNumber=${seller.number}`)
        .send({ documentType: DOCUMENT_TYPE, identityProof: PROOF })
      expect(onlyQuery.status).toBe(BAD_REQUEST)
    })
  })

  // The index of an organization is complete or it is not: a row that stays pending would block every other case of the organization, so these
  // cases run in the other organization of the suite, where nothing else asks for a seller
  describe('the index of the sellers must be complete', () => {
    const asB = () => api(app, ctx.adminB, ctx.storeB)
    const openInB = (documentNumber: string) =>
      asB().post(ApiRoutes.compliance.dsrSeller).send(bodyOf(documentNumber))

    it('refuses to search while a seller is unreadable, then works after a person settles it with who and when, and keeps it listed', async () => {
      const number = '777000111'
      await purchaseOf(ctx.orgB.id, { number })
      const unreadable = await purchaseOf(ctx.orgB.id, { hash: null })
      await flag(ctx.orgB.id, unreadable)

      const before = await owner.dataSubjectRequest.count({
        where: { organizationId: ctx.orgB.id }
      })
      const refusedOpen = await openInB(number)
      expect(refusedOpen.status).toBe(CONFLICT)
      expect(codeOf(refusedOpen.body)).toBe(ErrorCodes.SELLER_INDEX_INCOMPLETE)
      expect(await owner.dataSubjectRequest.count({ where: { organizationId: ctx.orgB.id } })).toBe(
        before
      )
      const status = await asB().get(ApiRoutes.compliance.dsrSellerIndex)
      expect(status.status).toBe(OK)
      expect((status.body as { pending: number }).pending).toBe(1)

      // Half of the permissions is not enough, and a reason that is free text is refused
      const halfActor = await actorWithPermissions(owner, app, {
        prefix,
        organizationId: ctx.orgB.id,
        storeId: ctx.storeB.id,
        name: 'halfSettleB',
        permissions: [Permissions.FINANCE_MANAGE_PURCHASES]
      })
      expect(
        (
          await api(app, halfActor, ctx.storeB)
            .post(ApiRoutes.compliance.dsrSellerIndexSettle(unreadable))
            .send({ reason: 'key_lost' })
        ).status
      ).toBe(FORBIDDEN)
      expect(
        (
          await asB()
            .post(ApiRoutes.compliance.dsrSellerIndexSettle(unreadable))
            .send({ reason: 'I looked' })
        ).status
      ).toBe(BAD_REQUEST)

      const settled = await asB()
        .post(ApiRoutes.compliance.dsrSellerIndexSettle(unreadable))
        .send({ reason: 'key_lost' })
      expect(settled.status).toBe(OK)
      expect(settled.body).toMatchObject({
        purchaseId: unreadable,
        settledBy: ctx.adminB.id,
        settleReason: 'key_lost'
      })
      expect((settled.body as { settledAt: string | null }).settledAt).not.toBeNull()
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.SELLER_INDEX_UNREADABLE_SETTLED,
        resourceId: unreadable
      })
      expect(entry?.userId).toBe(ctx.adminB.id)
      expect(entry?.metadata).toEqual({ reason: 'key_lost' })

      // Still listed, as decided; and a decision under the same key is taken once
      const after = await asB().get(ApiRoutes.compliance.dsrSellerIndex)
      const listed = after.body as {
        pending: number
        data: { purchaseId: string; settledAt: string | null }[]
      }
      expect(listed.pending).toBe(0)
      expect(listed.data.find(mark => mark.purchaseId === unreadable)?.settledAt).not.toBeNull()
      expect(
        (
          await asB()
            .post(ApiRoutes.compliance.dsrSellerIndexSettle(unreadable))
            .send({ reason: 'key_lost' })
        ).status
      ).toBe(CONFLICT)

      // The requests work again and say how many sellers were left out when they were opened
      const opened = await openInB(number)
      expect(opened.status).toBe(CREATED)
      const [requested] = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_SELLER_REQUESTED,
        resourceId: (opened.body as RequestBody).id
      })
      expect((requested?.metadata as { indexGaps: number }).indexGaps).toBe(1)
    })

    it('does not settle a seller of another organization, one that does not exist, or one that was indexed meanwhile', async () => {
      const foreign = await purchaseOf(ctx.orgB.id, { hash: null })
      await flag(ctx.orgB.id, foreign)
      const settleAsA = (id: string) =>
        api(app, fiscalAndReview, ctx.storeA)
          .post(ApiRoutes.compliance.dsrSellerIndexSettle(id))
          .send({ reason: 'key_lost' })
      expect((await settleAsA(foreign)).status).toBe(NOT_FOUND)
      expect((await settleAsA(randomUUID())).status).toBe(NOT_FOUND)
      expect(
        await owner.excludedSubjectSellerIndexMark.count({
          where: { purchaseId: foreign, settledAt: null }
        })
      ).toBe(1)
      // A row that is flagged but already carries the hash of the current key is no longer waiting for a decision
      const indexed = await purchaseOf(ctx.orgA.id)
      await flag(ctx.orgA.id, indexed)
      expect((await settleAsA(indexed)).status).toBe(CONFLICT)
    })

    it('does not settle a row the sweep never flagged: the decision is only for what the index could not read', async () => {
      const notFlagged = await purchaseOf(ctx.orgB.id, { hash: null })
      const response = await asB()
        .post(ApiRoutes.compliance.dsrSellerIndexSettle(notFlagged))
        .send({ reason: 'key_lost' })
      expect(response.status).toBe(NOT_FOUND)
      const status = await asB().get(ApiRoutes.compliance.dsrSellerIndex)
      expect((status.body as { pending: number }).pending).toBeGreaterThanOrEqual(1)
    })
  })

  describe('deciding a request', () => {
    async function inReview(): Promise<{ id: string; number: string; ids: string[] }> {
      const seller = await freshSeller()
      const response = await open(ctx.adminA, bodyOf(seller.number))
      expect(response.status).toBe(CREATED)
      return { id: (response.body as RequestBody).id, ...seller }
    }
    const approve = (id: string, actor: Actor) =>
      api(app, actor, ctx.storeA)
        .post(ApiRoutes.compliance.dsrSellerApprove(id))
        .send({ confirm: true, reason: REASON })
    const reject = (id: string, actor: Actor = ctx.adminA) =>
      api(app, actor, ctx.storeA)
        .post(ApiRoutes.compliance.dsrSellerReject(id))
        .send({ reason: REASON })
    const close = (id: string, actor: Actor = ctx.adminA) =>
      api(app, actor, ctx.storeA)
        .post(ApiRoutes.compliance.dsrSellerClose(id))
        .send({ reason: REASON })

    it('keeps the opener from approving, takes the approval of another person, and refuses a second approval by the same one', async () => {
      const { id } = await inReview()
      const self = await approve(id, ctx.adminA)
      expect(self.status).toBe(FORBIDDEN)
      const approved = await approve(id, secondAdmin)
      expect(approved.status).toBe(OK)
      expect((approved.body as RequestBody).status).toBe(DsrStatus.IN_PROGRESS)
      expect((approved.body as RequestBody).approvals.map(approval => approval.userId)).toEqual([
        secondAdmin.id
      ])
      expect(codeOf((await approve(id, secondAdmin)).body)).toBe(ErrorCodes.DSR_NOT_REVIEWABLE)
      expect(emailsOf(app).jobs).toHaveLength(0)
    })

    it('takes the reason of a decision from a closed list: free text about the seller is refused and never stored', async () => {
      const { id } = await inReview()
      const typed = 'He is the brother of the owner, DUI 01234567-8'
      for (const response of [
        await api(app, secondAdmin, ctx.storeA)
          .post(ApiRoutes.compliance.dsrSellerApprove(id))
          .send({ confirm: true, reason: typed }),
        await api(app, ctx.adminA, ctx.storeA)
          .post(ApiRoutes.compliance.dsrSellerReject(id))
          .send({ reason: typed }),
        await api(app, secondAdmin, ctx.storeA)
          .post(ApiRoutes.compliance.dsrSellerClose(id))
          .send({ reason: typed })
      ]) {
        expect(response.status).toBe(BAD_REQUEST)
      }
      const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
      expect(row.notes).toBeNull()
      expect(row.status).toBe(DsrStatus.MANUAL_REVIEW)
      const approved = await approve(id, secondAdmin)
      expect(approved.status).toBe(OK)
      expect((approved.body as { notes: string }).notes).toBe(
        DsrSellerDecisionReasons.IDENTITY_VERIFIED
      )
    })

    it('refuses the decisions to a person without both permissions', async () => {
      const { id } = await inReview()
      for (const actor of [purchasesOnly, reviewOnly]) {
        expect((await approve(id, actor)).status).toBe(FORBIDDEN)
        expect((await reject(id, actor)).status).toBe(FORBIDDEN)
        expect((await close(id, actor)).status).toBe(FORBIDDEN)
        expect(
          (await api(app, actor, ctx.storeA).get(ApiRoutes.compliance.dsrSellerById(id))).status
        ).toBe(FORBIDDEN)
      }
      expect((await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })).status).toBe(
        DsrStatus.MANUAL_REVIEW
      )
    })

    it('rejects a request in review and forgets the hash of the seller and the proof', async () => {
      const { id } = await inReview()
      const rejected = await reject(id)
      expect(rejected.status).toBe(OK)
      expect((rejected.body as RequestBody).status).toBe(DsrStatus.REJECTED)
      const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
      expect(row.sellerDocumentHash).toBeNull()
      expect(row.sellerIdentityProofSealed).toBeNull()
      expect(row.sellerPurchaseIds).toEqual([])
      expect(row.completedAt).not.toBeNull()
      expect(codeOf((await reject(id)).body)).toBe(ErrorCodes.DSR_ALREADY_COMPLETED)
      expect(emailsOf(app).jobs).toHaveLength(0)
    })

    it('rejects an approved request too, so a request nobody can finish does not keep the seller slot', async () => {
      const { id, number } = await inReview()
      expect((await approve(id, secondAdmin)).status).toBe(OK)
      expect((await reject(id, secondAdmin)).status).toBe(OK)
      // The seller can be asked for again
      expect((await open(ctx.adminA, bodyOf(number))).status).toBe(CREATED)
    })

    it('closes only an approved request, as retained, with the legal basis marked as an inference and the end of the ten years', async () => {
      const seller = await freshSeller()
      // The last purchase is the one that counts for the end of the retention
      await purchaseOf(ctx.orgA.id, { number: seller.number, purchasedOn: '2026-11-20' })
      const opened = await open(ctx.adminA, bodyOf(seller.number))
      const id = (opened.body as RequestBody).id
      // Not before the approval
      expect(codeOf((await close(id)).body)).toBe(ErrorCodes.DSR_NOT_REVIEWABLE)
      expect((await approve(id, secondAdmin)).status).toBe(OK)
      // The person who opened the request does not end it
      expect((await close(id, ctx.adminA)).status).toBe(FORBIDDEN)
      const closed = await close(id, secondAdmin)
      expect(closed.status).toBe(OK)
      const view = closed.body as RequestBody
      expect(view.status).toBe(DsrStatus.COMPLETED)
      expect(view.retainedRecordsSummary).toMatchObject({
        legalBasis: 'legal_obligation',
        inference: true,
        purchases: 3,
        documents: 0
      })
      // Ten years after the LAST record: the latest day any of the records was written (or dated)
      const written = await owner.excludedSubjectPurchase.findMany({
        where: { id: { in: view.purchaseIds } },
        select: { createdAt: true, purchasedOn: true }
      })
      const last = new Date(
        Math.max(...written.flatMap(p => [p.createdAt.getTime(), p.purchasedOn.getTime()]))
      )
      expect(view.retainedRecordsSummary?.retentionEndsOn).toBe(retentionEndsOn(last, 10))
      // Nothing was erased: the purchases are all there
      expect(
        await owner.excludedSubjectPurchase.count({ where: { id: { in: view.purchaseIds } } })
      ).toBe(3)
      const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
      expect(row.sellerDocumentHash).toBeNull()
      expect(row.sellerIdentityProofSealed).toBeNull()
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_SELLER_RETAINED,
        resourceId: id
      })
      expect(entry?.metadata).toEqual({
        type: DsrType.EXCLUDED_SUBJECT_SELLER,
        purchases: 3,
        documents: 0
      })
      expect(emailsOf(app).jobs).toHaveLength(0)
      // Ended: nothing decides it again
      expect(codeOf((await close(id)).body)).toBe(ErrorCodes.DSR_ALREADY_COMPLETED)
    })

    it('refuses every decision on a request that ended, and settles a race between an approval and a rejection', async () => {
      const rejected = await inReview()
      expect((await reject(rejected.id)).status).toBe(OK)
      const completed = await inReview()
      expect((await approve(completed.id, secondAdmin)).status).toBe(OK)
      expect((await close(completed.id, secondAdmin)).status).toBe(OK)
      for (const ended of [rejected.id, completed.id]) {
        for (const answer of [
          await approve(ended, secondAdmin),
          await reject(ended),
          await close(ended, secondAdmin)
        ]) {
          expect(answer.status).toBe(CONFLICT)
          expect(codeOf(answer.body)).toBe(ErrorCodes.DSR_ALREADY_COMPLETED)
        }
      }
      const status = async (id: string): Promise<string> =>
        (await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })).status
      expect(await status(rejected.id)).toBe(DsrStatus.REJECTED)
      expect(await status(completed.id)).toBe(DsrStatus.COMPLETED)

      // Approval and rejection at the same time: the row is locked, so they take turns. The request always ends rejected; an approval that
      // came second is refused, and one that came first is the one the rejection then ends
      const raced = await inReview()
      const [approval, rejection] = await Promise.all([
        approve(raced.id, secondAdmin),
        reject(raced.id)
      ])
      expect(rejection.status).toBe(OK)
      expect([OK, CONFLICT]).toContain(approval.status)
      const after = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id: raced.id } })
      expect(after.status).toBe(DsrStatus.REJECTED)
      expect(after.sellerDocumentHash).toBeNull()
      expect(after.completedAt).not.toBeNull()
    })

    it('lists and reads the requests of the organization, filtered by state', async () => {
      const { id } = await inReview()
      const listed = await asAdmin().get(
        `${ApiRoutes.compliance.dsrSeller}?status=${DsrStatus.MANUAL_REVIEW}`
      )
      expect(listed.status).toBe(OK)
      expect((listed.body as { data: { id: string }[] }).data.map(row => row.id)).toContain(id)
      expect((await asAdmin().get(`${ApiRoutes.compliance.dsrSeller}?type=erasure`)).status).toBe(
        BAD_REQUEST
      )
    })
  })

  describe('the marks of the seller index are written by the functions and by nothing else', () => {
    it('gives the applications no INSERT, UPDATE, DELETE or TRUNCATE on the table, only the read', async () => {
      const allowed = async (role: string, privilege: string): Promise<boolean> =>
        (
          await owner.$queryRaw<{ allowed: boolean }[]>`
            SELECT has_table_privilege(${role}, 'excluded_subject_seller_index_marks', ${privilege}) AS allowed`
        )[0]?.allowed === true
      for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
        expect(await allowed(role, 'SELECT')).toBe(true)
        for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          expect(await allowed(role, privilege)).toBe(false)
        }
      }
    })

    it('answers 42501 to a direct write as the role of the api, in the context of its own organization', async () => {
      const client = new pg.Client({ connectionString: connectionUrls().app })
      await client.connect()
      try {
        await client.query('BEGIN')
        await client.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
        await expect(
          client.query(
            `INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code) VALUES ($1, $2, 'key_mismatch')`,
            [ctx.orgA.id, randomUUID()]
          )
        ).rejects.toMatchObject({ code: '42501' })
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
        await client.end()
      }
    })
  })

  describe('the table keeps the two queues apart', () => {
    it('refuses a request of a customer with no store and a request of a seller with one', async () => {
      const common = {
        organizationId: ctx.orgA.id,
        status: DsrStatus.MANUAL_REVIEW,
        deadlineAt: new Date(Date.now() + 30 * DAY_MS)
      }
      await expect(
        owner.dataSubjectRequest.create({
          data: { ...common, storeId: null, type: DsrType.ERASURE, subjectType: 'customer' }
        })
      ).rejects.toThrow(/chk_dsr_seller_scope/)
      await expect(
        owner.dataSubjectRequest.create({
          data: {
            ...common,
            storeId: ctx.storeA.id,
            type: DsrType.EXCLUDED_SUBJECT_SELLER,
            subjectType: DsrType.EXCLUDED_SUBJECT_SELLER
          }
        })
      ).rejects.toThrow(/chk_dsr_seller_scope/)
      // And a customer's request cannot carry what belongs to a seller's
      await expect(
        owner.dataSubjectRequest.create({
          data: {
            ...common,
            storeId: ctx.storeA.id,
            type: DsrType.ERASURE,
            subjectType: 'customer',
            sellerPurchaseIds: [randomUUID()]
          }
        })
      ).rejects.toThrow(/chk_dsr_seller_fields/)
    })
  })
})
