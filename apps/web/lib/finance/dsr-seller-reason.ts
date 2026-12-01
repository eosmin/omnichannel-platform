import {
  DSR_SELLER_APPROVE_REASONS,
  DSR_SELLER_CLOSE_REASONS,
  DSR_SELLER_DECISION_REASONS,
  DSR_SELLER_REJECT_REASONS,
  type DsrSellerDecisionReason
} from '@platform/core/domain'

import { DsrSellerDecisions, type DsrSellerDecisionKind } from './use-dsr-seller'

// The reason a stored request shows, if it is one of the closed list (a value outside it is not drawn)
export function dsrSellerReasonOf(value: string): DsrSellerDecisionReason | undefined {
  return DSR_SELLER_DECISION_REASONS.find(known => known === value)
}

// The reasons each decision offers and the api accepts: a reason that does not fit the action is never drawn
export function dsrSellerReasonsFor(
  kind: DsrSellerDecisionKind
): readonly DsrSellerDecisionReason[] {
  if (kind === DsrSellerDecisions.APPROVE) return DSR_SELLER_APPROVE_REASONS
  return kind === DsrSellerDecisions.REJECT ? DSR_SELLER_REJECT_REASONS : DSR_SELLER_CLOSE_REASONS
}

// The reason a person chose, if THIS decision takes it (a value outside its list never reaches the api)
export function dsrSellerChoiceOf(
  value: string,
  kind: DsrSellerDecisionKind
): DsrSellerDecisionReason | undefined {
  return dsrSellerReasonsFor(kind).find(known => known === value)
}
