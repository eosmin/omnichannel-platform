import { DSR_SELLER_DECISION_REASONS, type DsrSellerDecisionReason } from '@platform/core/domain'

// The reason a person chose, if it is one of the closed list (a value outside it never reaches the api)
export function dsrSellerReasonOf(value: string): DsrSellerDecisionReason | undefined {
  return DSR_SELLER_DECISION_REASONS.find(known => known === value)
}
