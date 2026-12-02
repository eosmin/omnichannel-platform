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
import { PrismaService } from '@platform/core/database'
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
  fileExpiresAt: string | null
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
        VALUES (${id}, ${organizationId}, ${`seller-${id}`}, ${options.purchasedOn ?? '2026-11-01'}::date, ${DOCUMENT_TYPE}, decode('02' || repeat('00', 40), 'hex'), ${hash}, 1000, 0, 100, '1', '2', '2', '1', 'seller-suite')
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
          .send({ reason: DsrSellerDecisionReasons.REQUEST_WITHDRAWN })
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

    it('keeps the 404 when the transaction of the audit of an empty lookup fails, and logs no more than the kind of error', async () => {
      const prisma = app.get(PrismaService, { strict: false })
      const spy = jest
        .spyOn(prisma, 'detachedTenantTransaction')
        .mockRejectedValueOnce(new Error('connection lost: 888000997'))
      try {
        const response = await open(ctx.adminA, bodyOf('888000997'))
        expect(response.status).toBe(NOT_FOUND)
        expect(codeOf(response.body)).toBe(ErrorCodes.DSR_SELLER_NOT_FOUND)
        expect(JSON.stringify(response.body)).not.toContain('connection lost')
      } finally {
        spy.mockRestore()
      }
    })

    it('refuses a second open request for the same seller', async () => {
      const seller = await freshSeller()
      expect((await open(ctx.adminA, bodyOf(seller.number))).status).toBe(CREATED)
      const again = await open(secondAdmin, bodyOf(seller.number))
      expect(again.status).toBe(CONFLICT)
      // The code the web has words for: a generic conflict reads as "someone changed it" and hides that one is open
      expect(codeOf(again.body)).toBe(ErrorCodes.DSR_SELLER_REQUEST_OPEN)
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
        .send({ reason: DsrSellerDecisionReasons.REQUEST_WITHDRAWN })
    const close = (id: string, actor: Actor = ctx.adminA, reason: string = REASON) =>
      api(app, actor, ctx.storeA).post(ApiRoutes.compliance.dsrSellerClose(id)).send({ reason })
    // The file the worker makes (its content is proved in dsr-seller-export.spec.ts): closing to hand the data over waits for it
    const withFile = (id: string) =>
      owner.dataSubjectRequest.update({
        where: { id },
        data: { resultKey: `dsr-exports/${id}.zip`, resultExpiresAt: new Date(Date.now() + DAY_MS) }
      })

    it('keeps the opener from approving, takes the approval of another person, and refuses a second approval by the same one', async () => {
      const { id } = await inReview()
      const self = await approve(id, ctx.adminA)
      expect(self.status).toBe(FORBIDDEN)
      // Its own code, not the generic "no permission": the person is an administrator and the text must say who has to decide
      expect(codeOf(self.body)).toBe(ErrorCodes.DSR_SELLER_SAME_PERSON)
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

    // The matrix reason x action: approving takes only "identity verified", rejecting takes every reason but that one, closing takes them all.
    // A refused reason changes nothing in the row
    describe.each(Object.values(DsrSellerDecisionReasons))('the reason %s', reason => {
      const approves = reason === DsrSellerDecisionReasons.IDENTITY_VERIFIED
      const send = (action: 'approve' | 'reject' | 'close', id: string, actor: Actor) =>
        api(app, actor, ctx.storeA)
          .post(
            action === 'approve'
              ? ApiRoutes.compliance.dsrSellerApprove(id)
              : action === 'reject'
                ? ApiRoutes.compliance.dsrSellerReject(id)
                : ApiRoutes.compliance.dsrSellerClose(id)
          )
          .send(action === 'approve' ? { confirm: true, reason } : { reason })

      it(`${approves ? 'approves' : 'refuses to approve'} with it`, async () => {
        const { id } = await inReview()
        const response = await send('approve', id, secondAdmin)
        expect(response.status).toBe(approves ? OK : BAD_REQUEST)
        const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
        expect(row.status).toBe(approves ? DsrStatus.IN_PROGRESS : DsrStatus.MANUAL_REVIEW)
        if (!approves) {
          expect(row.notes).toBeNull()
          expect(row.approvals).toEqual([])
        }
      })

      it(`${approves ? 'refuses to reject' : 'rejects'} with it`, async () => {
        const { id } = await inReview()
        const response = await send('reject', id, ctx.adminA)
        expect(response.status).toBe(approves ? BAD_REQUEST : OK)
        const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
        expect(row.status).toBe(approves ? DsrStatus.MANUAL_REVIEW : DsrStatus.REJECTED)
        if (approves) expect(row.notes).toBeNull()
      })

      it('closes with it', async () => {
        const { id } = await inReview()
        expect((await approve(id, secondAdmin)).status).toBe(OK)
        await withFile(id)
        const response = await send('close', id, secondAdmin)
        expect(response.status).toBe(OK)
        expect((response.body as RequestBody).status).toBe(DsrStatus.COMPLETED)
      })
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
      const selfClose = await close(id, ctx.adminA)
      expect(selfClose.status).toBe(FORBIDDEN)
      // Its own code: the text of the screen says the person cannot close it either, and a generic "no permission" would say something else
      expect(codeOf(selfClose.body)).toBe(ErrorCodes.DSR_SELLER_SAME_PERSON)
      // Handing the data over needs the file: without it the closing is a 409 and the request stays open
      const early = await close(id, secondAdmin)
      expect(early.status).toBe(CONFLICT)
      expect(codeOf(early.body)).toBe(ErrorCodes.DSR_SELLER_EXPORT_REQUIRED)
      expect((await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })).status).toBe(
        DsrStatus.IN_PROGRESS
      )
      await withFile(id)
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

    it('closes without a file when the reason says nothing is handed over, and waits for the file when it says the data is', async () => {
      const { id } = await inReview()
      expect((await approve(id, secondAdmin)).status).toBe(OK)
      for (const reason of [
        DsrSellerDecisionReasons.IDENTITY_VERIFIED,
        DsrSellerDecisionReasons.LEGAL_RETENTION
      ]) {
        expect(codeOf((await close(id, secondAdmin, reason)).body)).toBe(
          ErrorCodes.DSR_SELLER_EXPORT_REQUIRED
        )
      }
      expect(
        (await close(id, secondAdmin, DsrSellerDecisionReasons.REQUEST_WITHDRAWN)).status
      ).toBe(OK)
    })

    it('does not close on a file past its date, and a closing that hands nothing over takes an existing file out of reach', async () => {
      const stale = await inReview()
      expect((await approve(stale.id, secondAdmin)).status).toBe(OK)
      await owner.dataSubjectRequest.update({
        where: { id: stale.id },
        data: {
          resultKey: `dsr-exports/${stale.id}.zip`,
          resultExpiresAt: new Date(Date.now() - 1000)
        }
      })
      expect(codeOf((await close(stale.id, secondAdmin)).body)).toBe(
        ErrorCodes.DSR_SELLER_EXPORT_REQUIRED
      )
      expect(
        (await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id: stale.id } })).status
      ).toBe(DsrStatus.IN_PROGRESS)

      const withdrawn = await inReview()
      expect((await approve(withdrawn.id, secondAdmin)).status).toBe(OK)
      await withFile(withdrawn.id)
      const closed = await close(
        withdrawn.id,
        secondAdmin,
        DsrSellerDecisionReasons.REQUEST_WITHDRAWN
      )
      expect(closed.status).toBe(OK)
      // The file made before the decision is out of reach at once: the date is now, so the download refuses it and the nightly purge deletes it
      const row = await owner.dataSubjectRequest.findUniqueOrThrow({ where: { id: withdrawn.id } })
      expect(row.resultExpiresAt?.getTime()).toBeLessThanOrEqual(Date.now())
    })

    it('refuses every decision on a request that ended, and settles a race between an approval and a rejection', async () => {
      const rejected = await inReview()
      expect((await reject(rejected.id)).status).toBe(OK)
      const completed = await inReview()
      expect((await approve(completed.id, secondAdmin)).status).toBe(OK)
      await withFile(completed.id)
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

    it('says until when the file stands: nothing while it is not made, its date once it is, and nothing for a date with no file under it', async () => {
      const { id } = await inReview()
      const read = async (): Promise<RequestBody> =>
        (await asAdmin().get(ApiRoutes.compliance.dsrSellerById(id))).body as RequestBody
      expect((await approve(id, secondAdmin)).status).toBe(OK)
      expect((await read()).fileExpiresAt).toBeNull()
      // A date without a file (the key is what says there is one) is not a file
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { resultExpiresAt: new Date(Date.now() + DAY_MS) }
      })
      expect((await read()).fileExpiresAt).toBeNull()
      const until = new Date(Date.now() + 3 * DAY_MS)
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { resultKey: `dsr-exports/${id}.zip`, resultExpiresAt: until }
      })
      expect((await read()).fileExpiresAt).toBe(until.toISOString())
      const listed = (await asAdmin().get(ApiRoutes.compliance.dsrSeller)).body as {
        data: RequestBody[]
      }
      expect(listed.data.find(row => row.id === id)?.fileExpiresAt).toBe(until.toISOString())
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

  // The guard of the marks (trigger `trg_seller_index_marks_guard` and `trg_seller_index_marks_no_truncate`) binds even the owner of the table: a
  // mark is never deleted, its purchase and its day of flag never change, and a decision is never taken back or changed, except to be taken again
  // under ANOTHER key by a later decision. Written as the owner, so only the trigger and the CHECK can refuse.
  describe('the marks of the seller index cannot be rewritten, not even by the owner', () => {
    const KEY_ONE = 's00000001'
    const KEY_TWO = 's00000002'
    const KEY_THREE = 's00000003'
    const IMMUTABLE = /SELLER_INDEX_MARK_IMMUTABLE/

    async function undecidedMark(): Promise<string> {
      const purchaseId = await purchaseOf(ctx.orgA.id, { hash: null })
      await flag(ctx.orgA.id, purchaseId)
      return purchaseId
    }
    const decide = (purchaseId: string, keyId: string, settledAt: string, by = ctx.adminA.id) =>
      owner.$executeRaw`
        UPDATE excluded_subject_seller_index_marks
           SET settled_by = ${by}, settled_at = ${settledAt}::timestamp, settle_reason = 'key_lost', settled_key_id = ${keyId}
         WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
    const markOf = async (purchaseId: string) =>
      (
        await owner.$queryRaw<
          {
            settled_by: string | null
            settled_at: Date | null
            settle_reason: string | null
            settled_key_id: string | null
          }[]
        >`SELECT settled_by, settled_at, settle_reason, settled_key_id FROM excluded_subject_seller_index_marks
           WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      )[0]

    it('refuses to delete or truncate a mark', async () => {
      const purchaseId = await undecidedMark()
      await expect(
        owner.$executeRaw`DELETE FROM excluded_subject_seller_index_marks WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(IMMUTABLE)
      // On a connection of its own and inside a transaction that is always rolled back: if the trigger were missing, the TRUNCATE would empty the
      // marks of the shared database before the case failed, and now it empties nothing
      const client = new pg.Client({ connectionString: connectionUrls().owner })
      await client.connect()
      try {
        await client.query('BEGIN')
        // The history of the decisions (a table that points at the marks) makes Postgres refuse a TRUNCATE of a referenced table before any
        // trigger runs (0A000, feature not supported): refused either way, and the trigger stays as the second wall
        await expect(
          client.query('TRUNCATE TABLE excluded_subject_seller_index_marks')
        ).rejects.toMatchObject({ code: '0A000' })
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
        await client.end()
      }
      expect(await markOf(purchaseId)).toBeDefined()
    })
    it('refuses a TRUNCATE of the marks with its own trigger when nothing references the table', async () => {
      // The history of the decisions makes Postgres refuse the TRUNCATE first; with that foreign key off (in a transaction that is always rolled
      // back) the trigger is what refuses
      const client = new pg.Client({ connectionString: connectionUrls().owner })
      await client.connect()
      try {
        await client.query('BEGIN')
        await client.query(
          'ALTER TABLE excluded_subject_seller_index_decisions DROP CONSTRAINT excluded_subject_seller_index_decisions_mark_fkey'
        )
        await expect(
          client.query('TRUNCATE TABLE excluded_subject_seller_index_marks')
        ).rejects.toThrow(IMMUTABLE)
      } finally {
        await client.query('ROLLBACK').catch(() => undefined)
        await client.end()
      }
    })

    it('refuses to change the purchase or the day of the flag of a mark', async () => {
      const purchaseId = await undecidedMark()
      const other = await purchaseOf(ctx.orgA.id, { hash: null })
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_seller_index_marks SET flagged_at = flagged_at + interval '1 day' WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(IMMUTABLE)
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_seller_index_marks SET purchase_id = ${other} WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(IMMUTABLE)
    })

    it('refuses to take a decision back or to change its person or reason under the same key', async () => {
      const purchaseId = await undecidedMark()
      expect(await decide(purchaseId, KEY_ONE, '2026-11-29 05:00:00')).toBe(1)
      const decided = await markOf(purchaseId)
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_seller_index_marks
           SET settled_at = NULL, settled_by = NULL, settle_reason = NULL, settled_key_id = NULL
         WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(IMMUTABLE)
      await expect(
        decide(purchaseId, KEY_ONE, '2026-11-29 05:00:00', ctx.adminB.id)
      ).rejects.toThrow(IMMUTABLE)
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_seller_index_marks SET settle_reason = 'other_reason'
         WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(IMMUTABLE)
      await expect(decide(purchaseId, KEY_ONE, '2026-11-30 05:00:00')).rejects.toThrow(IMMUTABLE)
      expect(await markOf(purchaseId)).toEqual(decided)
    })

    it('takes a new decision under ANOTHER key, never an older one, and never one that changes the same key', async () => {
      const purchaseId = await undecidedMark()
      await decide(purchaseId, KEY_ONE, '2026-11-29 05:00:00')
      // Another key and a later day: a rotation made the decision stale, a person decides again
      expect(await decide(purchaseId, KEY_TWO, '2026-11-30 05:00:00', ctx.adminB.id)).toBe(1)
      expect(await markOf(purchaseId)).toMatchObject({
        settled_by: ctx.adminB.id,
        settled_key_id: KEY_TWO
      })
      // Another key with an EARLIER day than the decision it replaces: refused
      await expect(decide(purchaseId, KEY_THREE, '2026-11-29 06:00:00')).rejects.toThrow(IMMUTABLE)
      // Another key and the same instant is a decision taken in the same moment: allowed (never earlier)
      expect(await decide(purchaseId, KEY_THREE, '2026-11-30 05:00:00')).toBe(1)
    })

    it('keeps the check that a decision is whole: a person with the day, the reason and a key of the right shape', async () => {
      const purchaseId = await undecidedMark()
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_seller_index_marks SET settled_at = now() AT TIME ZONE 'UTC'
         WHERE organization_id = ${ctx.orgA.id} AND purchase_id = ${purchaseId}`
      ).rejects.toThrow(/chk_seller_index_marks_settled/)
      // A decision with every part but one: the person, or the reason, is missing
      for (const missing of ['settled_by', 'settle_reason']) {
        await expect(
          owner.$executeRawUnsafe(
            `UPDATE excluded_subject_seller_index_marks
                SET settled_at = now() AT TIME ZONE 'UTC', settled_key_id = '${KEY_ONE}',
                    settled_by = ${missing === 'settled_by' ? 'NULL' : `'${ctx.adminA.id}'`},
                    settle_reason = ${missing === 'settle_reason' ? 'NULL' : `'key_lost'`}
              WHERE organization_id = '${ctx.orgA.id}' AND purchase_id = '${purchaseId}'`
          )
        ).rejects.toThrow(/chk_seller_index_marks_settled/)
      }
      for (const badKey of ['s0000001', 'S00000001', 's0000000g', 'key']) {
        await expect(decide(purchaseId, badKey, '2026-11-29 05:00:00')).rejects.toThrow(
          /chk_seller_index_marks_settled/
        )
      }
      expect(await markOf(purchaseId)).toMatchObject({ settled_at: null, settled_by: null })
    })

    it('answers 42501 to the settle function without the person of the context, and 23514 to a key or reason of a bad shape', async () => {
      const purchaseId = await undecidedMark()
      const client = new pg.Client({ connectionString: connectionUrls().app })
      await client.connect()
      const settle = async (
        person: string | null,
        keyId: string | null,
        reason: string | null
      ): Promise<void> => {
        await client.query('BEGIN')
        try {
          await client.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
          if (person !== null) {
            await client.query("SELECT set_config('app.user_id', $1, true)", [person])
          }
          await client.query('SELECT fiscal_settle_unreadable_seller($1, $2, $3, $4)', [
            ctx.orgA.id,
            purchaseId,
            keyId,
            reason
          ])
        } finally {
          await client.query('ROLLBACK').catch(() => undefined)
        }
      }
      try {
        await expect(settle(null, KEY_ONE, 'key_lost')).rejects.toMatchObject({ code: '42501' })
        for (const [keyId, reason] of [
          ['bad', 'key_lost'],
          [null, 'key_lost'],
          [KEY_ONE, 'Free text'],
          [KEY_ONE, null]
        ] as const) {
          await expect(settle(ctx.adminA.id, keyId, reason)).rejects.toMatchObject({
            code: '23514'
          })
        }
      } finally {
        await client.end()
      }
      expect((await markOf(purchaseId))?.settled_at).toBeNull()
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
