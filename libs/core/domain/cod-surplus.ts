// The surplus of a cash-on-delivery remittance (TDD_18 §4.2, Step 4B.8b-2c PR5): a line whose reported cash is MORE than the guide was expected to
// bring. Constants and pure rules only; the books and the database enforce them. Core knows no carrier: the cap is a column of the connection.

// The life of a hold: it is born pending and ONE decision moves it, never back (the database refuses any other change)
export enum SurplusHoldStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected'
}

// What a person decides about a pending hold
export enum SurplusDecision {
  APPROVE = 'approve',
  REJECT = 'reject'
}

export const SurplusDecisionTarget: Readonly<Record<SurplusDecision, SurplusHoldStatus>> = {
  [SurplusDecision.APPROVE]: SurplusHoldStatus.APPROVED,
  [SurplusDecision.REJECT]: SurplusHoldStatus.REJECTED
}

// Why a hold was decided as it was: a closed list, never free text (a free reason is not audited). The first two are what a person picks; the
// last one is what the system writes when the remittance of a pending hold is voided (no entry follows).
export enum SurplusDecisionReason {
  // The carrier's figure is right: the cash is ours
  CARRIER_CONFIRMED = 'carrier_confirmed',
  // The customer paid more than the guide asked (a tip, a rounding of the carrier) and it is kept
  CUSTOMER_OVERPAID = 'customer_overpaid',
  // The figure is a mistake of the carrier or of the file: the cash is owed back to the carrier
  CARRIER_ERROR = 'carrier_error',
  // The remittance of the hold was voided before anyone decided
  REMITTANCE_VOIDED = 'remittance_voided'
}

export const SurplusApproveReasons: readonly SurplusDecisionReason[] = [
  SurplusDecisionReason.CARRIER_CONFIRMED,
  SurplusDecisionReason.CUSTOMER_OVERPAID
]
export const SurplusRejectReasons: readonly SurplusDecisionReason[] = [
  SurplusDecisionReason.CARRIER_ERROR
]

export const SurplusLimits = {
  // The largest cap of a connection: a tolerance above this is a typo, not a tolerance (the same ceiling of a line of a remittance)
  MAX_CAP_CENTS: 100_000_000,
  // The holds one page of the list shows
  PAGE_SIZE: 50
} as const

// What of a line is held: the whole surplus (reported over expected) when it is MORE than the cap of the connection, else nothing. A line with no
// expected amount (a guide that holds no cash on delivery) has no surplus to speak of. The books clear the receivable only for what is not held.
export function surplusOf(
  line: { reportedCents: number; expectedCents: number | null },
  capCents: number
): number {
  if (line.expectedCents === null) return 0
  const surplus = line.reportedCents - line.expectedCents
  return surplus > capCents ? surplus : 0
}
