// What fixes the state of an invoice 14 for the constancia: the document, where it stands, whether an invalidation holds it and when it was
// last written. Pure, so the export can compute it again from the live row under its lock
export function excludedSubjectInvoiceStamp(document: {
  id: string
  status: string
  voidClaimKey: string | null
  voidEventCode: string | null
  updatedAt: Date
}): string {
  return [
    document.id,
    document.status,
    document.voidClaimKey ?? '-',
    document.voidEventCode ?? '-',
    document.updatedAt.toISOString()
  ].join(':')
}

export interface FiscalAnnexSourceDigest {
  readonly receiptId: string
  readonly sha256: string
  // Whether the receipt went into the file (false: left out on purpose, or with no document and no credit)
  readonly included: boolean
  // When its document was last written (an ISO instant), or '-' when it has none: the export checks it again under its lock
  readonly documentStamp: string
}
