// What fixes the state of an invoice 14 for the constancia: the document, where it stands, whether an invalidation holds it and the instant it
// was issued (what the file declares). `updatedAt` is left out on purpose: a write that changes none of these (a re-seal, a delivery, a queue
// attempt) must not refuse an export. Pure, so the export can compute it again from the live row under its lock
export function excludedSubjectInvoiceStamp(document: {
  id: string
  status: string
  voidClaimKey: string | null
  voidEventCode: string | null
  issuedAt: Date | null
}): string {
  return [
    document.id,
    document.status,
    document.voidClaimKey ?? '-',
    document.voidEventCode ?? '-',
    document.issuedAt?.toISOString() ?? '-'
  ].join(':')
}

// The stamp of ALL the live invoices of one record: the original in full (it is what the file declares), and of a substitute made first only that
// it exists (its id), because its own moves (queued, sent, accepted) change no cell of the file. Without an original (a repair of the data) every
// invoice is stamped in full. In the order of the ids, so the order the rows are read in never changes it; '-' when there is none. The export
// computes it again under its lock: a substitute made after the file was read changes it, and so does the end of the original
export function excludedSubjectInvoicesStamp(
  documents: readonly {
    id: string
    status: string
    voidClaimKey: string | null
    voidEventCode: string | null
    replacesDocumentId: string | null
    issuedAt: Date | null
  }[]
): string {
  if (documents.length === 0) return '-'
  const hasOriginal = documents.some(document => document.replacesDocumentId === null)
  return [...documents]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(document =>
      hasOriginal && document.replacesDocumentId !== null
        ? `substitute:${document.id}`
        : excludedSubjectInvoiceStamp(document)
    )
    .join('|')
}
