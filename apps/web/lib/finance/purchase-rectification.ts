import { z } from 'zod'

import { ApiError } from '@platform/api-client'
import {
  PURCHASE_RECTIFICATION_REASONS,
  PurchaseConflicts,
  type PurchaseRectificationReason
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'

// The months of an exported annex that held a receipt, as the api names them (`YYYY-MM`)
const monthsSchema = z.array(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)).min(1)

// The months an answer says an exported annex held the document of the receipt, or null when the error is not that refusal (the change
// of a document that an export held is refused until it is a rectification). The metadata is parsed, never trusted
export function exportedMonthsOf(error: unknown): readonly string[] | null {
  return conflictMonthsOf(error, 'conflict', PurchaseConflicts.DOCUMENT_EXPORTED)
}

// The months of a refusal that names its cause under `metadata[key]` (the purchases say `conflict`, the fiscal documents say `reason`):
// null unless it is a 409 with that very cause and a well-formed list of months
export function conflictMonthsOf(
  error: unknown,
  key: 'conflict' | 'reason',
  cause: string
): readonly string[] | null {
  if (!(error instanceof ApiError)) return null
  if (error.status !== HttpStatusCodes.CONFLICT) return null
  if (error.metadata[key] !== cause) return null
  const parsed = monthsSchema.safeParse(error.metadata['months'])
  return parsed.success ? [...parsed.data].sort() : null
}

// The reason chosen, or undefined while none is (or it is not one of the closed list)
export function rectificationReasonOf(value: string): PurchaseRectificationReason | undefined {
  return PURCHASE_RECTIFICATION_REASONS.find(reason => reason === value)
}

// The year and month of a `YYYY-MM` the api named, for the person to read in the language of the screen
export function monthOf(month: string): { year: number; month: number } {
  const [year = '0', number = '0'] = month.split('-')
  return { year: Number(year), month: Number(number) }
}
