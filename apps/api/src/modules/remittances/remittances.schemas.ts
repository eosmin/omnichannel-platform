import { z } from 'zod'

import {
  PaginationLimits,
  RemittanceStatus,
  SurplusApproveReasons,
  SurplusDecision,
  SurplusDecisionReason,
  SurplusHoldStatus,
  SurplusLimits,
  SurplusRejectReasons,
  uuidSchema,
  queryIntSchema
} from '@platform/core/domain'

import { cursorSchema } from '../customers/list-cursor'

export const remittanceIdSchema = uuidSchema

// One page of the remittances of the store, newest first. A cursor that is not ours, or a limit out of range, is a malformed
// query (400), not an empty page.
export const listRemittancesQuerySchema = z.strictObject({
  cursor: cursorSchema.optional(),
  limit: queryIntSchema(1, PaginationLimits.MAX).default(PaginationLimits.DEFAULT),
  status: z.enum(RemittanceStatus).optional(),
  connectionId: uuidSchema.optional()
})
export type ListRemittancesQuery = z.output<typeof listRemittancesQuerySchema>

// The surplus a remittance reported over what its guides were expected to bring (E5b): the holds of the store, the oldest first (what has waited longest
// is decided first). Pending by default: that is the list somebody works through.
export const listSurplusHoldsQuerySchema = z.strictObject({
  status: z.enum(SurplusHoldStatus).default(SurplusHoldStatus.PENDING),
  limit: queryIntSchema(1, SurplusLimits.PAGE_SIZE).default(SurplusLimits.PAGE_SIZE)
})
export type ListSurplusHoldsQuery = z.output<typeof listSurplusHoldsQuerySchema>

// The decision, and why: a reason of the closed list that fits it. Who decides is never in the body (it is the person of the request).
export const decideSurplusSchema = z
  .strictObject({
    decision: z.enum(SurplusDecision),
    reason: z.enum(SurplusDecisionReason)
  })
  .refine(
    body =>
      (body.decision === SurplusDecision.APPROVE
        ? SurplusApproveReasons
        : SurplusRejectReasons
      ).includes(body.reason),
    { path: ['reason'] }
  )
export type DecideSurplusBody = z.output<typeof decideSurplusSchema>
