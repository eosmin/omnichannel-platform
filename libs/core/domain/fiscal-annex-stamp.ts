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
