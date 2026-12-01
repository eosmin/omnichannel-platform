import type { PinoLogger } from 'nestjs-pino'

import {
  type CredentialCipher,
  DecryptionError,
  failureOf,
  REFUSE_FORMAT_1
} from '@platform/core/crypto'
import { SealedOpenLog, SealedValueKind } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'

// The ids a log line names to find the row (never a value of it)
export interface SealedRef {
  organizationId?: string
  documentId?: string
  issuerId?: string
  customerId?: string
  contingencyId?: string
  batchId?: string
}

// The kinds whose column is bound to its row (Step 7.3-S18): a reader of one of them that does not give the data is a mistake of the code, and
// it fails at once, with the switch on or off, instead of failing at run time on the first value of format 2. A kind joins the list in the PR
// that binds its column (3-B added the three of the documents); `aad` stays optional for the kinds not on it.
// The same list is the one of the sweep of the binding (`FiscalResealService`), so a kind cannot be swept and not demand its data, or the reverse.
export const BOUND_SEALED_KINDS: ReadonlySet<SealedValueKind> = new Set([
  SealedValueKind.CUSTOMER_DATA,
  SealedValueKind.ISSUER_CREDENTIALS,
  SealedValueKind.EXCLUDED_SELLER,
  SealedValueKind.RESPONSIBLE,
  SealedValueKind.RECEIVER,
  SealedValueKind.BUILT_PAYLOAD,
  SealedValueKind.VOID_EVENT
])

// A reader that turns "cannot be opened" into "no value" must turn only THAT into it: a mistake of the code (a reader that gives no data for a
// bound kind, which `openSealed` refuses at once) is never taken for a damaged row, or it would pass for one in silence
export function rethrowUnlessUnreadable(error: unknown): void {
  if (!(error instanceof DecryptionError)) throw error
}

// The values already logged in this window (by what, the row and the cause): the oldest goes when the map is full. A Map keeps the order
// of insertion, so the first key is the oldest.
const loggedAt = new Map<string, number>()

// For the specs: forget what was logged
export function resetSealedOpenLog(): void {
  loggedAt.clear()
}

// True once per value, cause and window; false for a repeat inside it
function firstInWindow(key: string, now: number): boolean {
  const last = loggedAt.get(key)
  if (last !== undefined && now - last < SealedOpenLog.WINDOW_MS) return false
  loggedAt.delete(key)
  loggedAt.set(key, now)
  if (loggedAt.size > SealedOpenLog.MAX_REMEMBERED) {
    const oldest = loggedAt.keys().next().value
    if (oldest !== undefined) loggedAt.delete(oldest)
  }
  return true
}

// Opens a sealed value of the fiscal area or throws what the cipher threw. A value that does not open is logged with the name of the error,
// the cause as a code with no data (`failureOf`) and the ids of the row: never `error.message`, never the sealed bytes (a rotated key, a
// damaged row and a missing key look alike to a person, and tell an operator different things to do).
export function openSealed(
  cipher: CredentialCipher,
  logger: PinoLogger,
  sealed: Uint8Array,
  what: SealedValueKind,
  ref: SealedRef,
  // A read that only lists (a page of documents) fails quietly: the paths that act on the value (submit, evidence, contingency) log it
  quiet = false,
  // What binds the value to its row, where its column is bound (a value stored without it opens just the same until the last step of S18)
  aad?: string
): Record<string, unknown> {
  if (aad === undefined && BOUND_SEALED_KINDS.has(what)) {
    throw new Error(`a sealed value of the kind ${what} is bound to its row: open it with its data`)
  }
  try {
    // The rotation window: a value not sealed again yet still opens (with the previous key, when the deployment holds one)
    return cipher.openRotating(sealed, aad, REFUSE_FORMAT_1).credentials
  } catch (error) {
    const failure = failureOf(error)
    if (!quiet && firstInWindow(JSON.stringify([what, failure, ref]), Date.now())) {
      logger.error(
        { errorName: errorName(error), failure, what, ...ref },
        'a sealed fiscal value cannot be opened'
      )
    }
    throw error
  }
}
