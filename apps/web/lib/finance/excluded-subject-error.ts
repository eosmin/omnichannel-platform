import { ApiError } from '@platform/api-client'
import { ExcludedSubjectConflicts, ExcludedSubjectProblems } from '@platform/core/domain'

import { type Field, Fields } from './excluded-subject-form'

// What the api says about a purchase from an excluded subject that its error code alone does not: why a valid request was refused by the state
// of the data (`metadata.conflict`) and which rule of the provider the codes of the request broke (`metadata.problems`). Each has its own
// text, and the ones that name a field point at it so the focus can go there. Null when the error carries none the screen knows: the caller
// then shows the message of its code.
const CONFLICTS: readonly string[] = Object.values(ExcludedSubjectConflicts)

export const PROBLEM_FIELDS: Readonly<Record<string, Field>> = {
  [ExcludedSubjectProblems.SELLER_DOCUMENT_TYPE_INVALID]: Fields.SELLER_DOCUMENT_TYPE,
  [ExcludedSubjectProblems.SELLER_DOCUMENT_NUMBER_INVALID]: Fields.SELLER_DOCUMENT_NUMBER,
  [ExcludedSubjectProblems.PURCHASED_IN_THE_FUTURE]: Fields.PURCHASED_ON,
  [ExcludedSubjectProblems.SERIES_INVALID]: Fields.DOCUMENT_SERIES,
  [ExcludedSubjectProblems.GENERATION_CODE_INVALID]: Fields.GENERATION_CODE,
  [ExcludedSubjectProblems.VAT_WITHHELD_INVALID]: Fields.VAT_WITHHELD,
  [ExcludedSubjectProblems.OPERATION_TYPE_INVALID]: Fields.OPERATION_TYPE,
  // The classification is three codes that are valid only together: the first is where the focus goes
  [ExcludedSubjectProblems.CLASSIFICATION_INVALID]: Fields.EXPENSE_CLASS
}

export interface ExcludedSubjectRefusal {
  // `conflicts.<code>` or `rules.<code>` in the texts of the screen
  key: `conflicts.${string}` | `rules.${string}`
  // The field the refusal is about, when it names one
  field: Field | null
}

export function excludedSubjectRefusalOf(error: unknown): ExcludedSubjectRefusal | null {
  if (!(error instanceof ApiError)) return null
  const conflict = error.metadata['conflict']
  if (typeof conflict === 'string' && CONFLICTS.includes(conflict)) {
    return { key: `conflicts.${conflict}`, field: null }
  }
  const problems = error.metadata['problems']
  if (Array.isArray(problems)) {
    const known = problems.find(
      (problem): problem is string => typeof problem === 'string' && problem in PROBLEM_FIELDS
    )
    if (known !== undefined) return { key: `rules.${known}`, field: PROBLEM_FIELDS[known] ?? null }
  }
  return null
}
