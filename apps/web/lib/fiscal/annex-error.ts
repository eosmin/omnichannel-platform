import { ApiError } from '@platform/api-client'
import { FiscalAnnexRefusals, FiscalConflictReasons } from '@platform/core/domain'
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

export type AnnexFailure =
  | {
      kind: typeof AnnexFailureKinds.REFUSED
      code: string | null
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
const KNOWN_REFUSALS: readonly string[] = Object.values(FiscalAnnexRefusals)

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
      return {
        kind: AnnexFailureKinds.REFUSED,
        // A code of a provider the screen has no words for is still a refusal: it is told in general terms
        code: typeof code === 'string' && KNOWN_REFUSALS.includes(code) ? code : null,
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
