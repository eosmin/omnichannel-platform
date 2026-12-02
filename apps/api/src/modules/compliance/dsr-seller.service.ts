import { randomUUID } from 'node:crypto'

import { Inject, Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'
import { z } from 'zod'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  ComplianceConfig,
  DsrRejectionReasons,
  LegalBases,
  SELLER_INDEX_KEY,
  type SellerIndexKey,
  sellerDocumentHash
} from '@platform/core/compliance'
import { CredentialCipher, SealedPurposes, sealedAad } from '@platform/core/crypto'
import { isUniqueViolationOf, PrismaService, type PrismaTransaction } from '@platform/core/database'
import {
  type CreateDsrSellerRequestBody,
  type DsrSellerApproveBody,
  type DsrSellerDecisionBody,
  type DsrSellerRejectBody,
  DAY_MS,
  DsrSellerIndexNames,
  DsrSellerLimits,
  DSR_SELLER_REASONS_WITH_FILE,
  DsrSellerResourceTypes,
  DsrSellerRetention,
  DsrStatus,
  DsrType,
  retentionEndsOn
} from '@platform/core/domain'
import {
  ErrorCodes,
  errorName,
  HttpStatusCodes,
  PlatformException,
  resourceNotFound
} from '@platform/core/errors'
import { sellerIndexPendingWhere } from '@platform/fiscal/runtime'

import { lockScope } from '../finance/finance.support'
import type { Actor } from '../tenancy'

import { inOrganizationTransaction } from './dsr-seller-context'

const TYPE = DsrType.EXCLUDED_SUBJECT_SELLER
const ENDED: readonly string[] = [DsrStatus.COMPLETED, DsrStatus.REJECTED, DsrStatus.CANCELLED]
const OPEN: readonly string[] = [DsrStatus.MANUAL_REVIEW, DsrStatus.IN_PROGRESS]

const approvalsSchema = z.array(z.object({ userId: z.string(), at: z.iso.datetime() }))
const approvalsOf = (value: unknown): { userId: string; at: string }[] => {
  const parsed = approvalsSchema.safeParse(value)
  return parsed.success ? parsed.data : []
}

// What a request of the seller's data shows. Never the number, the name, the hash or the proof of identity: the request names the purchases by id
// and the screen of the purchases (which masks the seller) is where they are read.
export interface DsrSellerRequestView {
  id: string
  status: string
  requestedAt: string
  deadlineAt: string
  requestedBy: string | null
  reviewedBy: string | null
  reviewedAt: string | null
  completedAt: string | null
  approvals: { userId: string; at: string }[]
  purchaseIds: string[]
  // Sellers that a decision left out of the index when the request was opened: the search may have missed purchases of them
  indexGaps: number
  rejectionReason: string | null
  retainedRecordsSummary: DsrSellerRetainedSummary | null
  // The code of the last decision (a closed list, never text a person typed)
  notes: string | null
  // The day the file of the request stands until; null while it is not made yet (the file is made by a daily job after the approval)
  fileExpiresAt: string | null
}

// What a closed request says it kept, and why. The legal basis and the end of the retention are the reading of the project (an inference
// written in the plan with an owner), not a quotation of a law: `inference` says so in the data itself, where a screen can show it
export type DsrSellerRetainedSummary = {
  legalBasis: string
  inference: true
  purchases: number
  documents: number
  retentionEndsOn: string
}

const retainedSchema = z.object({
  legalBasis: z.string(),
  inference: z.literal(true),
  purchases: z.number().int().nonnegative(),
  documents: z.number().int().nonnegative(),
  retentionEndsOn: z.string()
})

const SELECT = {
  id: true,
  status: true,
  requestedAt: true,
  deadlineAt: true,
  requestedBy: true,
  reviewedBy: true,
  reviewedAt: true,
  completedAt: true,
  approvals: true,
  sellerPurchaseIds: true,
  sellerIndexGaps: true,
  rejectionReason: true,
  retainedRecordsSummary: true,
  notes: true,
  resultKey: true,
  resultExpiresAt: true
} as const

type Row = Awaited<ReturnType<typeof readRow>>

function readRow(tx: PrismaTransaction, organizationId: string, id: string) {
  return tx.dataSubjectRequest.findFirstOrThrow({
    where: { id, organizationId, type: TYPE },
    select: SELECT
  })
}

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString())

function viewOf(row: Row): DsrSellerRequestView {
  const retained = retainedSchema.safeParse(row.retainedRecordsSummary)
  return {
    id: row.id,
    status: row.status,
    requestedAt: row.requestedAt.toISOString(),
    deadlineAt: row.deadlineAt.toISOString(),
    requestedBy: row.requestedBy,
    reviewedBy: row.reviewedBy,
    reviewedAt: iso(row.reviewedAt),
    completedAt: iso(row.completedAt),
    approvals: approvalsOf(row.approvals),
    purchaseIds: row.sellerPurchaseIds,
    indexGaps: row.sellerIndexGaps,
    rejectionReason: row.rejectionReason,
    retainedRecordsSummary: retained.success ? retained.data : null,
    notes: row.notes,
    // A date with no file under it says nothing: the file exists when its key does
    fileExpiresAt: row.resultKey === null ? null : iso(row.resultExpiresAt)
  }
}

export interface DsrSellerRequestPage {
  data: DsrSellerRequestView[]
  nextCursor: string | null
  hasMore: boolean
}

function notReviewable(status: string): PlatformException {
  const ended = ENDED.includes(status)
  return new PlatformException(
    ended ? ErrorCodes.DSR_ALREADY_COMPLETED : ErrorCodes.DSR_NOT_REVIEWABLE,
    ended ? 'the data request already ended' : 'the data request is not in a state that takes this',
    HttpStatusCodes.CONFLICT,
    { status }
  )
}

// Its own code, not a conflict "kind": the web says the code in words, and the person learns why asking again changes nothing
const requestAlreadyOpen = (): PlatformException =>
  new PlatformException(
    ErrorCodes.DSR_SELLER_REQUEST_OPEN,
    'a request for this seller is already open',
    HttpStatusCodes.CONFLICT
  )

// The requests for the data of the seller of a purchase from an excluded subject (Step 7.2, DSR-seller PR 2a). A request belongs to the
// ORGANIZATION (no store): the organization is the guard's, never the body's; every query names it. The person who opens it is not the one who
// approves it. The seller's number reaches this service in the body of one call, is hashed and dropped: it is never stored, logged or audited.
@Injectable()
export class DsrSellerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly cipher: CredentialCipher,
    @Inject(SELLER_INDEX_KEY) private readonly indexKey: SellerIndexKey,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(DsrSellerService.name)
  }

  // Opens the request. The index must be complete (a partial one would find a person in part and say nothing about the rest); then the seller is
  // found by the hash. "Nothing found" is an answer only for a caller that holds the permissions of the route, and it is audited with no data.
  async create(
    organizationId: string,
    body: CreateDsrSellerRequestBody,
    actor: Actor
  ): Promise<DsrSellerRequestView> {
    const hash = sellerDocumentHash(
      organizationId,
      body.documentType,
      body.documentNumber,
      this.indexKey
    )
    // The id is chosen before the insert so the proof is bound to its request and its organization: a copy in another row does not open
    const requestId = randomUUID()
    const sealedProof = new Uint8Array(
      this.cipher.seal(
        { proof: body.identityProof },
        sealedAad(SealedPurposes.DSR_SELLER_PROOF, organizationId, requestId)
      )
    )
    const now = new Date()
    const outcome = await inOrganizationTransaction(
      this.prisma,
      organizationId,
      actor.userId,
      async tx => {
        // One request at a time for an organization: the check that the index is complete, the search, the check that none is open and the insert
        // are ONE unit, so what the search finds is what the index held when it was checked
        await lockScope(tx, `${organizationId}:dsr_seller_request`)
        const pending = await tx.excludedSubjectPurchase.count({
          where: sellerIndexPendingWhere(organizationId, this.indexKey.id)
        })
        if (pending > 0) {
          throw new PlatformException(
            ErrorCodes.SELLER_INDEX_INCOMPLETE,
            'the index of the sellers is not complete',
            HttpStatusCodes.CONFLICT,
            { pending }
          )
        }
        const purchases = await tx.excludedSubjectPurchase.findMany({
          where: { organizationId, sellerDocumentHash: hash },
          select: { id: true },
          orderBy: { id: 'asc' }
        })
        if (purchases.length === 0) return null
        const open = await tx.dataSubjectRequest.findFirst({
          where: {
            organizationId,
            type: TYPE,
            sellerDocumentHash: hash,
            status: { in: [...OPEN] }
          },
          select: { id: true }
        })
        if (open !== null) {
          throw requestAlreadyOpen()
        }
        const gaps = await tx.excludedSubjectSellerIndexMark.count({
          where: { organizationId, settledAt: { not: null }, settledKeyId: this.indexKey.id }
        })
        const created = await tx.dataSubjectRequest.create({
          data: {
            id: requestId,
            organizationId,
            storeId: null,
            type: TYPE,
            status: DsrStatus.MANUAL_REVIEW,
            subjectType: TYPE,
            requestedBy: actor.userId,
            requestedAt: now,
            verifiedAt: now,
            deadlineAt: new Date(
              now.getTime() + ComplianceConfig.DSR_RESPONSE_DEADLINE_DAYS * DAY_MS
            ),
            sellerDocumentHash: hash,
            sellerPurchaseIds: purchases.map(purchase => purchase.id),
            sellerIdentityProofSealed: sealedProof,
            sellerIndexGaps: gaps
          },
          select: { id: true }
        })
        return {
          view: viewOf(await readRow(tx, organizationId, created.id)),
          gaps,
          purchases: purchases.length
        }
      }
    ).catch((error: unknown) => {
      // The lock above makes this rare (two keys at once); when it happens it is the same answer as the open request
      if (isUniqueViolationOf(error, DsrSellerIndexNames.OPEN_REQUEST_OF_SELLER)) {
        throw requestAlreadyOpen()
      }
      throw error
    })
    if (outcome === null) {
      // The request ends in a 404, which rolls back the transaction of the request and with it an entry written inside it: this one is written
      // in a transaction of its own, so the attempt stays on record (no data of the seller, no id: there is no request)
      // If that transaction fails (the database), the answer stays the 404 the caller is owed: a 500 would tell a caller that nothing was found
      // from one that the platform broke, and the log names the kind of error only (no seller, no request)
      try {
        await this.prisma.detachedTenantTransaction(
          {
            storeIds: [actor.storeId],
            organizationIds: [organizationId],
            userId: actor.userId
          },
          () => {
            this.audit.log({
              action: AuditAction.DSR_SELLER_LOOKUP_EMPTY,
              actor: { userId: actor.userId },
              organizationId,
              storeId: actor.storeId,
              resourceType: DsrSellerResourceTypes.REQUEST,
              metadata: {},
              ipAddress: actor.ipAddress,
              userAgent: actor.userAgent
            })
            return Promise.resolve()
          }
        )
      } catch (error) {
        this.logger.error(
          { organizationId, errorName: errorName(error) },
          'the audit of an empty seller lookup could not be written'
        )
      }
      throw new PlatformException(
        ErrorCodes.DSR_SELLER_NOT_FOUND,
        'no purchase of that seller',
        HttpStatusCodes.NOT_FOUND
      )
    }
    this.audit.log({
      action: AuditAction.DSR_SELLER_REQUESTED,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: DsrSellerResourceTypes.REQUEST,
      resourceId: outcome.view.id,
      // Counts only: never the number, the name, the hash or the proof of identity
      metadata: { purchases: outcome.purchases, indexGaps: outcome.gaps },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
    return outcome.view
  }

  async list(
    organizationId: string,
    query: { status?: string | undefined; cursor?: string | undefined; limit: number }
  ): Promise<DsrSellerRequestPage> {
    return inOrganizationTransaction(this.prisma, organizationId, undefined, async tx => {
      if (query.cursor !== undefined) {
        const anchor = await tx.dataSubjectRequest.findFirst({
          where: { id: query.cursor, organizationId, type: TYPE },
          select: { id: true }
        })
        if (anchor === null) return { data: [], nextCursor: null, hasMore: false }
      }
      const rows = await tx.dataSubjectRequest.findMany({
        where: {
          organizationId,
          type: TYPE,
          ...(query.status === undefined ? {} : { status: query.status })
        },
        select: SELECT,
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        ...(query.cursor === undefined ? {} : { cursor: { id: query.cursor }, skip: 1 })
      })
      const page = rows.slice(0, query.limit)
      const hasMore = rows.length > query.limit
      return {
        data: page.map(viewOf),
        nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
        hasMore
      }
    })
  }

  async get(organizationId: string, id: string): Promise<DsrSellerRequestView> {
    return inOrganizationTransaction(this.prisma, organizationId, undefined, async tx => {
      const row = await tx.dataSubjectRequest.findFirst({
        where: { id, organizationId, type: TYPE },
        select: SELECT
      })
      if (row === null) throw resourceNotFound('data request')
      return viewOf(row)
    })
  }

  // The second person agrees. The one who opened the request does not approve it, and one person approves once. Approving does not erase
  // anything: the records of the seller are kept (see `close`).
  async approve(
    organizationId: string,
    id: string,
    body: DsrSellerApproveBody,
    actor: Actor
  ): Promise<DsrSellerRequestView> {
    const view = await inOrganizationTransaction(
      this.prisma,
      organizationId,
      actor.userId,
      async tx => {
        const row = await this.lock(tx, organizationId, id)
        if (row.status !== String(DsrStatus.MANUAL_REVIEW)) throw notReviewable(row.status)
        if (row.requestedBy !== null && row.requestedBy === actor.userId) {
          throw new PlatformException(
            ErrorCodes.DSR_SELLER_SAME_PERSON,
            'the approver is the person who made the request',
            HttpStatusCodes.FORBIDDEN
          )
        }
        const approvals = approvalsOf(row.approvals)
        if (approvals.some(approval => approval.userId === actor.userId)) {
          throw notReviewable(row.status)
        }
        const now = new Date()
        const next = [...approvals, { userId: actor.userId, at: now.toISOString() }]
        const complete = next.length >= ComplianceConfig.DSR_ERASURE_APPROVALS_REQUIRED
        const done = await tx.dataSubjectRequest.updateMany({
          where: { id, organizationId, type: TYPE, status: DsrStatus.MANUAL_REVIEW },
          data: {
            approvals: next,
            reviewedBy: actor.userId,
            reviewedAt: now,
            notes: body.reason,
            ...(complete ? { status: DsrStatus.IN_PROGRESS } : {})
          }
        })
        if (done.count !== 1) throw notReviewable(row.status)
        return viewOf(await readRow(tx, organizationId, id))
      }
    )
    this.log(AuditAction.DSR_APPROVED, organizationId, view, actor, {
      approvals: view.approvals.length
    })
    return view
  }

  // Ends the request without doing it. The hash of the seller and the ids of the purchases are dropped: nothing left in the request finds the
  // person again.
  async reject(
    organizationId: string,
    id: string,
    body: DsrSellerRejectBody,
    actor: Actor
  ): Promise<DsrSellerRequestView> {
    const view = await inOrganizationTransaction(
      this.prisma,
      organizationId,
      actor.userId,
      async tx => {
        const row = await this.lock(tx, organizationId, id)
        // Also an approved one: nothing has been done for it yet, and a request nobody can finish must not keep the seller's slot
        if (!OPEN.includes(row.status)) throw notReviewable(row.status)
        const now = new Date()
        const done = await tx.dataSubjectRequest.updateMany({
          where: { id, organizationId, type: TYPE, status: { in: [...OPEN] } },
          data: {
            status: DsrStatus.REJECTED,
            sellerPurchaseIds: [],
            rejectionReason: DsrRejectionReasons.REVIEWER_DECISION,
            notes: body.reason,
            reviewedBy: actor.userId,
            reviewedAt: now,
            completedAt: now,
            sellerDocumentHash: null,
            sellerIdentityProofSealed: null
          }
        })
        if (done.count !== 1) throw notReviewable(row.status)
        return viewOf(await readRow(tx, organizationId, id))
      }
    )
    this.log(AuditAction.DSR_REJECTED, organizationId, view, actor, {})
    return view
  }

  // Closes an approved request as "retained": the records of the seller stay, and the request says which and until when. Nothing is erased
  // here (the purchase and the invoice of an excluded subject are the buyer's accounting evidence); the erasure at the end of the retention is the
  // next PR. The legal basis and the end of the retention are an INFERENCE of the project (the plan carries the limit and its owner).
  // The end is ten years after the LAST of the purchases and the invoices linked to them (every store of the organization).
  async close(
    organizationId: string,
    id: string,
    body: DsrSellerDecisionBody,
    actor: Actor
  ): Promise<DsrSellerRequestView> {
    const view = await inOrganizationTransaction(
      this.prisma,
      organizationId,
      actor.userId,
      async tx => {
        const row = await this.lock(tx, organizationId, id)
        if (row.status !== String(DsrStatus.IN_PROGRESS)) throw notReviewable(row.status)
        // The person who opened the request does not end it either: two people take part from the opening to the close
        if (row.requestedBy !== null && row.requestedBy === actor.userId) {
          throw new PlatformException(
            ErrorCodes.DSR_SELLER_SAME_PERSON,
            'the closer is the person who made the request',
            HttpStatusCodes.FORBIDDEN
          )
        }
        // Closing to HAND THE DATA OVER waits for the file the worker makes (the export precedes the closing): without it the request would end
        // having delivered nothing. A reason that says nothing is handed over (withdrawn, duplicate, not applicable, identity not verified) is the
        // explicit decision to close without one.
        const hands = DSR_SELLER_REASONS_WITH_FILE.includes(body.reason)
        if (hands) {
          const exported = await tx.dataSubjectRequest.findFirstOrThrow({
            where: { id, organizationId, type: TYPE },
            select: { resultKey: true, resultExpiresAt: true }
          })
          // A file past its date is no file: the nightly purge has not run yet, and closing now would end the request having delivered nothing
          if (
            exported.resultKey === null ||
            exported.resultExpiresAt === null ||
            exported.resultExpiresAt <= new Date()
          ) {
            throw new PlatformException(
              ErrorCodes.DSR_SELLER_EXPORT_REQUIRED,
              'the data of the seller has not been exported yet',
              HttpStatusCodes.CONFLICT
            )
          }
        }
        const purchaseIds = row.sellerPurchaseIds
        const purchases = await tx.excludedSubjectPurchase.findMany({
          where: { organizationId, id: { in: purchaseIds } },
          select: { purchasedOn: true, createdAt: true }
        })
        const documents = await tx.fiscalDocument.findMany({
          where: { organizationId, purchaseId: { in: purchaseIds } },
          select: { createdAt: true, issuedAt: true }
        })
        const dates = [
          ...purchases.flatMap(purchase => [purchase.purchasedOn, purchase.createdAt]),
          ...documents.flatMap(document =>
            document.issuedAt === null
              ? [document.createdAt]
              : [document.createdAt, document.issuedAt]
          )
        ]
        const last = dates.reduce<Date | null>(
          (latest, date) => (latest === null || date > latest ? date : latest),
          null
        )
        const now = new Date()
        const summary: DsrSellerRetainedSummary = {
          legalBasis: LegalBases.LEGAL_OBLIGATION,
          inference: true,
          purchases: purchases.length,
          documents: documents.length,
          retentionEndsOn: retentionEndsOn(last ?? now, DsrSellerRetention.YEARS)
        }
        const done = await tx.dataSubjectRequest.updateMany({
          where: { id, organizationId, type: TYPE, status: DsrStatus.IN_PROGRESS },
          data: {
            status: DsrStatus.COMPLETED,
            completedAt: now,
            notes: body.reason,
            reviewedBy: actor.userId,
            reviewedAt: now,
            retainedRecordsSummary: summary,
            // A closing that hands nothing over takes the file out of reach NOW (the download refuses a file past its date and the nightly purge
            // deletes the object): a file made before the decision must not be given out for a request closed as "nothing is handed over"
            ...(hands ? {} : { resultExpiresAt: now }),
            sellerDocumentHash: null,
            sellerIdentityProofSealed: null
          }
        })
        if (done.count !== 1) throw notReviewable(row.status)
        return viewOf(await readRow(tx, organizationId, id))
      }
    )
    this.log(AuditAction.DSR_SELLER_RETAINED, organizationId, view, actor, {
      purchases: view.retainedRecordsSummary?.purchases ?? 0,
      documents: view.retainedRecordsSummary?.documents ?? 0
    })
    return view
  }

  private log(
    action: (typeof AuditAction)[keyof typeof AuditAction],
    organizationId: string,
    view: DsrSellerRequestView,
    actor: Actor,
    metadata: Record<string, number>
  ): void {
    this.audit.log({
      action,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: DsrSellerResourceTypes.REQUEST,
      resourceId: view.id,
      metadata: { type: TYPE, ...metadata },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
  }

  // The row of the request of THIS organization and of this kind, locked. Another organization's id, or a request of a customer, finds nothing:
  // a 404 like an id that does not exist.
  private async lock(tx: PrismaTransaction, organizationId: string, id: string): Promise<Row> {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM data_subject_requests
      WHERE id = ${id} AND organization_id = ${organizationId} AND type = ${TYPE} FOR UPDATE`
    if (found.length === 0) throw resourceNotFound('data request')
    return readRow(tx, organizationId, id)
  }
}

export const DSR_SELLER_PAGE_SIZE = DsrSellerLimits.PAGE_SIZE
