import {
  EXCLUDED_SUBJECT_VOID_REASONS,
  type ExcludedSubjectVoidReason,
  ExcludedSubjectConflicts
} from '@platform/core/domain'

import { conflictMonthsOf } from './purchase-rectification'

// The reason of the closed list a person chose, or undefined while none is (or the value is not one of the list)
export function voidReasonOf(value: string): ExcludedSubjectVoidReason | undefined {
  return EXCLUDED_SUBJECT_VOID_REASONS.find(reason => reason === value)
}

// The months of the exported annexes that held the record, when the refusal is "a record that an export held is voided with a rectification"
export function recordExportedMonthsOf(error: unknown): readonly string[] | null {
  return conflictMonthsOf(error, 'conflict', ExcludedSubjectConflicts.RECORD_EXPORTED)
}
