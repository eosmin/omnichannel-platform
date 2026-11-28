import type { FiscalDeliveryView, FiscalDocumentView } from '@platform/api-client'
import {
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDeliveryPending,
  FiscalDeliveryStatus,
  FiscalDeliverySubject,
  FiscalDocumentStatus,
  FiscalEvidenceKind,
  FiscalHandMeans,
  FiscalRejectionReasons
} from '@platform/core/domain'

// What a person may do with a fiscal document, read from the state the api sent. They mirror the rules of the api (`fiscal-rules.ts` of
// the runtime), which decides again on every call: a button that is shown here only saves a refused request. The web does not import the
// runtime, so the rules are written here once and a spec holds them to the states of the lifecycle.

export interface FiscalDocumentActions {
  // The receiver of a sale document that was refused or never sent: a credit note's receiver is its sale document's
  editReceiver: boolean
  // Sent again from a refusal, or from the queue when the job was lost
  retry: boolean
  // The invalidation of an accepted document: irreversible
  void: boolean
  // An accepted sale document with no replacement, when the provider asks for the replacement before the invalidation: it is made first and
  // the invalidation then names it
  replaceFirst: boolean
  // A voided sale document that has no replacement among the documents the person has loaded, or a voided credit note (its replacement is
  // the note of its return, which the web cannot see: the api refuses with `note_already_replaced`)
  replace: boolean
  // A refused document that was sent at least once and whose refusal is that the issuer changed: the person says it is not at the old issuer
  confirmIssuerChange: boolean
}

export function fiscalActionsOf(
  document: Pick<
    FiscalDocumentView,
    'id' | 'kind' | 'status' | 'attempts' | 'rejectionReason' | 'replacesDocumentId'
  >,
  replacedIds: ReadonlySet<string>,
  // Whether the provider's authority asks for the replacement before an invalidation (its manifest): then an accepted sale document can
  // be replaced first
  asksReplacementFirst = false
): FiscalDocumentActions {
  const sale = document.kind === FiscalDocumentKind.SALE
  // The server's rule: a remission note takes the receiver like a sale document, and a voided one is made again for its guide (the server
  // refuses it with a reason when the goods no longer travel or the guide has a live note)
  const remission = document.kind === FiscalDocumentKind.REMISSION_NOTE
  // The server's rule: the invoice of an excluded subject takes the seller like a sale its receiver, and a voided one is made again from its record
  const purchase = document.kind === FiscalDocumentKind.PURCHASE
  const refused = document.status === FiscalDocumentStatus.REJECTED
  const queued = document.status === FiscalDocumentStatus.QUEUED
  return {
    editReceiver:
      (sale || remission || purchase) && (refused || (queued && document.attempts === 0)),
    retry: refused || queued,
    void: document.status === FiscalDocumentStatus.ACCEPTED,
    replaceFirst:
      asksReplacementFirst &&
      sale &&
      document.status === FiscalDocumentStatus.ACCEPTED &&
      // A replacement is not replaced first (the server refuses it)
      document.replacesDocumentId === null &&
      !replacedIds.has(document.id),
    replace:
      document.status === FiscalDocumentStatus.VOIDED &&
      !purchase &&
      (sale ? !replacedIds.has(document.id) : true),
    confirmIssuerChange:
      refused &&
      document.attempts > 0 &&
      document.rejectionReason === FiscalRejectionReasons.ISSUER_CHANGED
  }
}

// The ids of the voided documents that a document of the list replaces: a voided one is replaced once
export const replacedIdsOf = (documents: readonly FiscalDocumentView[]): Set<string> =>
  new Set(
    documents.flatMap(document =>
      document.replacesDocumentId === null ? [] : [document.replacesDocumentId]
    )
  )

// What needs a person's attention: a refusal, or a document that stays in the queue after every attempt of its job was spent
export const FiscalAttention = { REJECTED: 'rejected', STUCK: 'stuck' } as const
export type FiscalAttentionKind = (typeof FiscalAttention)[keyof typeof FiscalAttention]

export function fiscalAttentionOf(
  document: Pick<FiscalDocumentView, 'status' | 'stuck'>
): FiscalAttentionKind | null {
  if (document.status === FiscalDocumentStatus.REJECTED) return FiscalAttention.REJECTED
  // The server says it (`isStuck`): a document kept in a contingency has the attempts of the whole window of its lot, so a count of
  // attempts here would call it stuck while it is still retrying
  if (document.status === FiscalDocumentStatus.QUEUED && document.stuck) {
    return FiscalAttention.STUCK
  }
  return null
}

const CORE_REJECTIONS: readonly string[] = Object.values(FiscalRejectionReasons)

// The reason core itself gave for a refusal has its own words; one a provider gave is its own code, shown as it came
export const coreRejectionOf = (reason: string | null): string | null =>
  reason !== null && CORE_REJECTIONS.includes(reason) ? reason : null

const CONFLICTS: readonly string[] = Object.values(FiscalConflictReasons)

// The `reason` the api gives with a refused action, when it is one the screen has words for
export const conflictReasonOf = (value: unknown): string | null =>
  typeof value === 'string' && CONFLICTS.includes(value) ? value : null

// The files of evidence a document has, by its state (the api makes them when the document is accepted or voided: what was built and the
// authority's answer to the acceptance from then on, its answer to the invalidation once it is voided). The two files of the receiver are
// made while the document is accepted and never after, and the two of the invalidation only when the event of it was kept (a void the
// authority already held has none), so a voided document has them only when `existing` says so (the api lists them); without that list a
// voided document offers none, so no button leads to a file that was never made.
export const fiscalEvidenceKindsOf = (
  document: Pick<FiscalDocumentView, 'status'>,
  existing: readonly FiscalEvidenceKind[] = []
): readonly FiscalEvidenceKind[] => {
  if (document.status === FiscalDocumentStatus.VOIDED) {
    return [
      FiscalEvidenceKind.DOCUMENT,
      FiscalEvidenceKind.RESPONSE,
      FiscalEvidenceKind.VOID_RESPONSE,
      ...[
        FiscalEvidenceKind.DTE_FILE,
        FiscalEvidenceKind.REPRESENTATION,
        FiscalEvidenceKind.VOID_DTE_FILE,
        FiscalEvidenceKind.VOID_REPRESENTATION
      ].filter(kind => existing.includes(kind))
    ]
  }
  return document.status === FiscalDocumentStatus.ACCEPTED
    ? [
        FiscalEvidenceKind.DOCUMENT,
        FiscalEvidenceKind.RESPONSE,
        FiscalEvidenceKind.DTE_FILE,
        FiscalEvidenceKind.REPRESENTATION
      ]
    : []
}

// Whether the panel shows the delivery of an invalidation: the system has recorded something about it, or it made files for it. A voided
// document of a provider that draws no invalidation has neither and owes no delivery, so no section would say "pending" for ever.
export const hasInvalidationToDeliver = (delivery: FiscalDeliveryView): boolean =>
  delivery.state !== FiscalDeliveryPending ||
  delivery.files.some(
    kind =>
      kind === FiscalEvidenceKind.VOID_REPRESENTATION || kind === FiscalEvidenceKind.VOID_DTE_FILE
  )

// What the panel offers to record as handed over while the files are still owed (the system did not give them: no row yet, or a row that says it
// could not): the files need both of them, the paper the representation alone. Nothing once the system or a person gave them.
export const handOverMeansOf = (
  delivery: FiscalDeliveryView,
  owed: boolean
): readonly FiscalHandMeans[] => {
  if (!owed || delivery.state === FiscalDeliveryStatus.SENT) return []
  const has = (kind: FiscalEvidenceKind): boolean => delivery.files.includes(kind)
  // The files of an invalidation are its own two kinds; the answer of the authority is handed over only when there is no event of ours to give
  // (neither of the two files exists), and no file is made for it
  if (delivery.subject === FiscalDeliverySubject.VOID) {
    const picture = has(FiscalEvidenceKind.VOID_REPRESENTATION)
    const file = has(FiscalEvidenceKind.VOID_DTE_FILE)
    return [
      ...(picture && file ? [FiscalHandMeans.DOWNLOAD] : []),
      ...(picture ? [FiscalHandMeans.PAPER] : []),
      ...(!picture && !file && has(FiscalEvidenceKind.VOID_RESPONSE)
        ? [FiscalHandMeans.ANSWER]
        : [])
    ]
  }
  return [
    ...(has(FiscalEvidenceKind.REPRESENTATION) && has(FiscalEvidenceKind.DTE_FILE)
      ? [FiscalHandMeans.DOWNLOAD]
      : []),
    ...(has(FiscalEvidenceKind.REPRESENTATION) ? [FiscalHandMeans.PAPER] : [])
  ]
}

// Whether a refusal of `retry` is the one that asks for the person's confirmation of an issuer change
export const isIssuerChangedInFlight = (reason: string | null): boolean =>
  reason === FiscalConflictReasons.ISSUER_CHANGED_IN_FLIGHT
