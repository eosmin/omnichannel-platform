import { ApiError } from '@platform/api-client'
import {
  type FiscalAnnexRefusal,
  FiscalAnnexRefusals,
  FiscalConflictReasons
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'

// Why the file of a month was not handed over, as the screen has words for it. The refusal carries a code, a count and the first ids of the
// receipts to complete (an id is no personal data: nothing of the supplier or of a customer comes with it).
export const AnnexFailureKinds = {
  REFUSED: 'refused',
  IN_PROGRESS: 'in_progress',
  SOURCE_CHANGED: 'source_changed',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  SAVE_FAILED: 'save_failed',
  OTHER: 'other'
} as const

// Where the staff goes to fix what a refusal names: the receipts of the purchases, or the records of the purchases from excluded subjects
export const AnnexRefusalTargets = {
  RECEIPTS: 'receipts',
  EXCLUDED_SUBJECT: 'excluded_subject'
} as const
export type AnnexRefusalTarget = (typeof AnnexRefusalTargets)[keyof typeof AnnexRefusalTargets]

// One entry per refusal of the core: a new refusal does not compile until it says where it is fixed
const TARGET_OF: Readonly<Record<FiscalAnnexRefusal, AnnexRefusalTarget>> = {
  [FiscalAnnexRefusals.PURCHASE_DOCUMENT_MISSING]: AnnexRefusalTargets.RECEIPTS,
  [FiscalAnnexRefusals.PURCHASE_LINES_INCONSISTENT]: AnnexRefusalTargets.RECEIPTS,
  [FiscalAnnexRefusals.PURCHASE_DOCUMENT_INVALID]: AnnexRefusalTargets.RECEIPTS,
  [FiscalAnnexRefusals.PURCHASE_SUPPLIER_INVALID]: AnnexRefusalTargets.RECEIPTS,
  [FiscalAnnexRefusals.PURCHASE_AMOUNTS_INVALID]: AnnexRefusalTargets.RECEIPTS,
  [FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_UNREADABLE]: AnnexRefusalTargets.EXCLUDED_SUBJECT,
  [FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_INVALID]: AnnexRefusalTargets.EXCLUDED_SUBJECT,
  [FiscalAnnexRefusals.EXCLUDED_SUBJECT_DOCUMENT_INVALID]: AnnexRefusalTargets.EXCLUDED_SUBJECT,
  [FiscalAnnexRefusals.EXCLUDED_SUBJECT_AMOUNTS_INVALID]: AnnexRefusalTargets.EXCLUDED_SUBJECT,
  [FiscalAnnexRefusals.EXCLUDED_SUBJECT_CLASSIFICATION_INVALID]:
    AnnexRefusalTargets.EXCLUDED_SUBJECT
}

export type AnnexFailure =
  | {
      kind: typeof AnnexFailureKinds.REFUSED
      code: FiscalAnnexRefusal | null
      // Null for a code the screen has no words for: it does not know where that is fixed, so it points nowhere
      target: AnnexRefusalTarget | null
      count: number | null
      ids: string[]
    }
  | {
      kind: Exclude<
        (typeof AnnexFailureKinds)[keyof typeof AnnexFailureKinds],
        typeof AnnexFailureKinds.REFUSED
      >
      error: unknown
    }

// The api names the first 20; a longer list is cut here too
const MAX_IDS_SHOWN = 20
const refusalOf = (code: unknown): FiscalAnnexRefusal | null =>
  Object.values(FiscalAnnexRefusals).find(known => known === code) ?? null

const idsOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string' && item.length <= 64)
        .slice(0, MAX_IDS_SHOWN)
    : []

// The file came but could not be handed to the person (the browser refused the download): said as such, never as "saved"
export class AnnexSaveError extends Error {
  constructor() {
    super('The file could not be saved')
    this.name = 'AnnexSaveError'
  }
}

export function annexFailureOf(error: unknown): AnnexFailure {
  if (error instanceof AnnexSaveError) return { kind: AnnexFailureKinds.SAVE_FAILED, error }
  if (!(error instanceof ApiError)) return { kind: AnnexFailureKinds.OTHER, error }
  const reason = error.metadata['reason']
  if (error.status === HttpStatusCodes.CONFLICT) {
    if (reason === FiscalConflictReasons.ANNEX_REFUSED) {
      const code = error.metadata['code']
      const count = error.metadata['count']
      const known = refusalOf(code)
      return {
        kind: AnnexFailureKinds.REFUSED,
        // A code of a provider the screen has no words for is still a refusal: it is told in general terms
        code: known,
        target: known === null ? null : TARGET_OF[known],
        count: typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : null,
        ids: idsOf(error.metadata['ids'])
      }
    }
    if (reason === FiscalConflictReasons.ANNEX_IN_PROGRESS) {
      return { kind: AnnexFailureKinds.IN_PROGRESS, error }
    }
    if (reason === FiscalConflictReasons.ANNEX_SOURCE_CHANGED) {
      return { kind: AnnexFailureKinds.SOURCE_CHANGED, error }
    }
  }
  if (error.status === HttpStatusCodes.FORBIDDEN)
    return { kind: AnnexFailureKinds.FORBIDDEN, error }
  if (error.status === HttpStatusCodes.NOT_FOUND)
    return { kind: AnnexFailureKinds.NOT_FOUND, error }
  return { kind: AnnexFailureKinds.OTHER, error }
}
