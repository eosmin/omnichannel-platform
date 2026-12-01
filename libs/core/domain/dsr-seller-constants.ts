import { z } from 'zod'

import { ExcludedSubjectLimits } from './excluded-subject-purchases'
import { singleLineText } from './validation'

// The request for the data of the seller of a purchase from an excluded subject (Step 7.2, DSR-seller PR 2a): a natural person who is neither a
// customer nor a user, found through the blind index of their identity document (`seller-index-constants.ts`). It belongs to the ORGANIZATION
// (its `store_id` is NULL) and is opened and decided by people of the organization, never through the public intake (which stays off).

export const DsrSellerLimits = {
  // The type of the document is a code of the provider (two digits); the number is the one of the purchase record
  DOCUMENT_TYPE_MAX_LENGTH: 2,
  DOCUMENT_NUMBER_MAX_LENGTH: ExcludedSubjectLimits.SELLER_DOCUMENT_MAX_LENGTH,
  // What the reviewer wrote to say how the person's identity was checked. Sealed, never shown back, never logged, never audited
  IDENTITY_PROOF_MIN_LENGTH: 10,
  IDENTITY_PROOF_MAX_LENGTH: 500,
  PAGE_SIZE: 100
} as const

// What a person of the organization sends to open the request. The document travels in the BODY (never a query or an address), is hashed and
// dropped; strict, so a field that is not here is refused instead of ignored
export const createDsrSellerRequestSchema = z.strictObject({
  documentType: z
    .string()
    .trim()
    .regex(/^\d{1,2}$/),
  documentNumber: z
    .string()
    .trim()
    .min(1)
    .max(DsrSellerLimits.DOCUMENT_NUMBER_MAX_LENGTH)
    .regex(/^[A-Za-z0-9 -]+$/),
  identityProof: singleLineText(
    DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH,
    DsrSellerLimits.IDENTITY_PROOF_MIN_LENGTH
  )
})
export type CreateDsrSellerRequestBody = z.infer<typeof createDsrSellerRequestSchema>

// Why a reviewer approves, rejects or closes a seller's request: a CLOSED list of codes, never free text. Free text about a third party would end
// up in the row and in the view (and a person who is not a customer cannot be shown what was typed about them)
export const DsrSellerDecisionReasons = {
  IDENTITY_VERIFIED: 'identity_verified',
  IDENTITY_NOT_VERIFIED: 'identity_not_verified',
  REQUEST_WITHDRAWN: 'request_withdrawn',
  DUPLICATE_REQUEST: 'duplicate_request',
  NOT_APPLICABLE: 'not_applicable',
  LEGAL_RETENTION: 'legal_retention'
} as const
export type DsrSellerDecisionReason =
  (typeof DsrSellerDecisionReasons)[keyof typeof DsrSellerDecisionReasons]
export const DSR_SELLER_DECISION_REASONS = Object.values(DsrSellerDecisionReasons) as [
  DsrSellerDecisionReason,
  ...DsrSellerDecisionReason[]
]
// The reasons each decision accepts (a matrix reason x action). Approving says "the identity was verified" and nothing else: a request whose
// reason says the identity was NOT verified must never reach the hand-over of a person's data. Rejecting cannot say "verified" either: it ends the
// request without doing it. Closing takes the whole list (the reasons that hand nothing over, and the ones that hand the file over)
export const DSR_SELLER_APPROVE_REASONS: readonly DsrSellerDecisionReason[] = [
  DsrSellerDecisionReasons.IDENTITY_VERIFIED
]
export const DSR_SELLER_REJECT_REASONS: readonly DsrSellerDecisionReason[] =
  DSR_SELLER_DECISION_REASONS.filter(
    reason => reason !== DsrSellerDecisionReasons.IDENTITY_VERIFIED
  )
export const DSR_SELLER_CLOSE_REASONS: readonly DsrSellerDecisionReason[] =
  DSR_SELLER_DECISION_REASONS
// Approving is a written decision: the box is ticked and the reason is the one that justifies it
export const dsrSellerApproveSchema = z.strictObject({
  confirm: z.literal(true),
  reason: z.literal(DsrSellerDecisionReasons.IDENTITY_VERIFIED)
})
export type DsrSellerApproveBody = z.infer<typeof dsrSellerApproveSchema>
// The reasons that close a request by HANDING THE DATA OVER: such a closing needs the file (the export of the worker) to exist. The others say that
// nothing is handed over (withdrawn, duplicate, not applicable, identity not verified), so there is nothing to wait for: the decision is explicit
export const DSR_SELLER_REASONS_WITH_FILE: readonly DsrSellerDecisionReason[] = [
  DsrSellerDecisionReasons.IDENTITY_VERIFIED,
  DsrSellerDecisionReasons.LEGAL_RETENTION
]
export const dsrSellerDecisionSchema = z.strictObject({
  reason: z.enum(DSR_SELLER_DECISION_REASONS)
})
export type DsrSellerDecisionBody = z.infer<typeof dsrSellerDecisionSchema>
export const dsrSellerRejectSchema = z.strictObject({
  reason: z.enum(
    DSR_SELLER_REJECT_REASONS as unknown as [DsrSellerDecisionReason, ...DsrSellerDecisionReason[]]
  )
})
export type DsrSellerRejectBody = z.infer<typeof dsrSellerRejectSchema>

// Why a person left an unreadable seller out of the index: a code, never free text (the decision is audited)
export const SellerIndexSettleReasons = {
  // The seal holds no readable document and the organization accepts that the seller cannot be found by a request
  SEAL_UNREADABLE_ACCEPTED: 'seal_unreadable_accepted',
  // The key that sealed it is gone (a rotation that lost it): the same effect, a different cause the operator wants to count
  KEY_LOST: 'key_lost'
} as const
export type SellerIndexSettleReason =
  (typeof SellerIndexSettleReasons)[keyof typeof SellerIndexSettleReasons]
export const SELLER_INDEX_SETTLE_REASONS = Object.values(SellerIndexSettleReasons) as [
  SellerIndexSettleReason,
  ...SellerIndexSettleReason[]
]

export const settleUnreadableSellerSchema = z.strictObject({
  reason: z.enum(SELLER_INDEX_SETTLE_REASONS)
})
export type SettleUnreadableSellerBody = z.infer<typeof settleUnreadableSellerSchema>

export const DsrSellerResourceTypes = {
  // The request for a seller's data (audit rows name it, never the seller)
  REQUEST: 'dsr_seller_request',
  SELLER_INDEX_MARK: 'excluded_subject_seller_index_mark'
} as const

// The unique index that allows one open request per seller (the migration of the request): a violation of it is an open request
export const DsrSellerIndexNames = {
  OPEN_REQUEST_OF_SELLER: 'uq_dsr_seller_open'
} as const

// What the retained-records summary of a closed seller request says (legal basis and end of retention are an INFERENCE of the project, written
// in the plan as a limit with an owner; a lawyer confirms them)
export const DsrSellerRetention = {
  YEARS: 10
} as const

// The end of a retention of `years` counted from a day: the same day and month `years` later, in UTC, as a date. A 29 February that has no
// counterpart ends on 1 March (the retention is never shorter than the years it names)
export function retentionEndsOn(from: Date, years: number): string {
  const end = new Date(from.getTime())
  end.setUTCFullYear(end.getUTCFullYear() + years)
  return end.toISOString().slice(0, 10)
}
