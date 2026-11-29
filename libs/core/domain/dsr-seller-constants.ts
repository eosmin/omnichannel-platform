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
  // The reason a reviewer gives when approving, rejecting or settling (it goes to the notes of the request)
  REASON_MAX_LENGTH: 500,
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
