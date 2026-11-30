import { ComplianceConfig, DsrExportFileReasons, DsrFailureCodes } from '@platform/core/compliance'
import { excludedSubjectSellerAad, fiscalDocumentReceiverAad } from '@platform/core/crypto'
import type { PrismaTransaction } from '@platform/core/database'
import { FiscalDocumentStatus, FiscalEvidenceKind, MediaStatus } from '@platform/core/domain'
import { STORES_ROOT } from '@platform/core/storage'
import { sellerIndexPendingWhere } from '@platform/fiscal/runtime'

import {
  type DsrExportAttachment,
  type DsrExportContent,
  type DsrExportDeps,
  type DsrExportFile,
  DsrExportTooLargeError,
  dsrFileEntryName,
  fiscalRecordOf,
  linesOf,
  totalsOf,
  within
} from './dsr-export-data'

// What the export of a seller's request holds (DSR-seller PR 2b): the purchases from an excluded subject whose seller the blind index finds, the
// invoices made for them in EVERY store of the organization, and the files of those invoices (the electronic document and its graphic representation, which the
// seller has the right to receive). The fields are named one by one (a column added tomorrow is not exported by default). The seller is found by
// the hash the request keeps, read again NOW: the ids the request kept when it was opened may be old, and a purchase recorded since belongs to
// the seller too. Every read names the organization; the hash holds it (`sellerDocumentHash(organizationId, ...)`), so another organization's
// seller with the same document is never read.

// What is not in the file, in the words of the manifest (the reader of the file is the seller)
export const DSR_SELLER_EXPORT_EXCLUDED = [
  'the proof of identity the reviewer wrote, the decisions and the internal notes of the team',
  'the accounting entries the buyer made from the purchase',
  'what the tax authority and the invoicing provider answered, the keys and the internal reasons of a fiscal document',
  'files that were not scanned clean, or that the platform no longer has (they are listed, with the reason)'
] as const

// Said to the seller inside the file, so that the copy is not read as an erasure. It states no article and no term as fact: the legal basis and the
// ten years are a reading of the project (`inference` in the plan, owner the accountant or the lawyer), so the file says only that the buyer keeps
// its records for the period the law requires of it
export const DSR_SELLER_EXPORT_NOTICE =
  'This file is a copy of the records the buyer keeps about your sales to it. Receiving it does not erase them: the buyer keeps its accounting and tax records for the period the law requires of it, and removes them only after that period.'

// A document that stands (accepted or voided) is owed to the seller with its file; one that has no clean file yet makes the export WAIT (the
// scan or the keeping of the evidence may be a minute behind), never go out with a hole: a partial file would pass for the whole
export class DsrSellerEvidencePendingError extends Error {
  readonly code = DsrFailureCodes.EXPORT_EVIDENCE_PENDING
  constructor() {
    super('a document of the seller has no clean file of its evidence yet')
  }
}

// A purchase of the seller still waits for the blind index: the search above would be partial
export class DsrSellerIndexIncompleteError extends Error {
  readonly code = DsrFailureCodes.EXPORT_INDEX_INCOMPLETE
  constructor() {
    super('the index of the sellers of the organization is not complete')
  }
}

export interface DsrSellerExportDeps extends DsrExportDeps {
  // The id of the key of the index: the rows still to index under it make the search partial
  readonly indexKeyId: string
}

// The files of a document that the seller is given: what the receiver is given when it is accepted, and when it is voided
const REQUIRED_KINDS: readonly string[] = [
  FiscalEvidenceKind.DTE_FILE,
  FiscalEvidenceKind.REPRESENTATION
]
const GIVEN_KINDS: readonly string[] = [
  ...REQUIRED_KINDS,
  FiscalEvidenceKind.VOID_DTE_FILE,
  FiscalEvidenceKind.VOID_REPRESENTATION
]
const STANDING: readonly string[] = [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED]

export async function collectSellerExport(
  tx: PrismaTransaction,
  organizationId: string,
  sellerDocumentHash: string,
  deps: DsrSellerExportDeps
): Promise<DsrExportContent> {
  const pending = await tx.excludedSubjectPurchase.count({
    where: sellerIndexPendingWhere(organizationId, deps.indexKeyId)
  })
  if (pending > 0) throw new DsrSellerIndexIncompleteError()

  const purchases = within(
    await tx.excludedSubjectPurchase.findMany({
      where: { organizationId, sellerDocumentHash, sellerErasedAt: null },
      orderBy: [{ purchasedOn: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        purchasedOn: true,
        sellerDocumentType: true,
        sellerEncrypted: true,
        documentSeries: true,
        generationCode: true,
        amountCents: true,
        vatWithheldCents: true,
        incomeTaxWithheldCents: true,
        operationType: true,
        createdAt: true,
        lines: {
          orderBy: { lineNo: 'asc' },
          select: { lineNo: true, description: true, kind: true, amountCents: true }
        },
        void: { select: { reason: true, voidedAt: true } }
      }
    })
  )
  const purchaseIds = purchases.map(purchase => purchase.id)

  const documents = within(
    await tx.fiscalDocument.findMany({
      where: { organizationId, purchaseId: { in: purchaseIds } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        storeId: true,
        purchaseId: true,
        documentType: true,
        status: true,
        externalNumber: true,
        sequenceNumber: true,
        correlative: true,
        currency: true,
        totalCents: true,
        taxCents: true,
        issuedAt: true,
        voidedAt: true,
        createdAt: true,
        linesSnapshot: true,
        receiverEncrypted: true
      }
    })
  )
  const documentIds = documents.map(document => document.id)
  const evidence =
    documentIds.length === 0
      ? []
      : within(
          await tx.media.findMany({
            where: {
              fiscalDocumentId: { in: documentIds },
              // The stores of those documents only (they belong to the organization): a row linked from elsewhere is never read
              storeId: { in: [...new Set(documents.map(document => document.storeId))] },
              fiscalEvidenceKind: { in: [...GIVEN_KINDS] }
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: {
              fiscalDocumentId: true,
              fiscalEvidenceKind: true,
              key: true,
              filename: true,
              status: true,
              contentType: true,
              createdAt: true
            }
          })
        )

  // The files, one by one: clean, in the folder of the store of their document, and still in the bucket
  const attachments: DsrExportAttachment[] = []
  const fileRows = new Map<string, Record<string, unknown>[]>()
  let index = 0
  for (const document of documents) {
    const rows: Record<string, unknown>[] = []
    fileRows.set(document.id, rows)
    const folder = `${STORES_ROOT}${document.storeId}/`
    // The files of a document that does not stand (queued, rejected, in contingency...) are not the ones the seller is owed: a representation of a
    // document the authority refused must not be handed over as if it were a valid one
    const mine = STANDING.includes(document.status)
      ? evidence.filter(file => file.fiscalDocumentId === document.id)
      : []
    for (const file of mine) {
      const base = { kind: file.fiscalEvidenceKind, contentType: file.contentType }
      if (file.status !== String(MediaStatus.CLEAN)) {
        rows.push({ ...base, included: false, reason: DsrExportFileReasons.NOT_SCANNED_CLEAN })
        continue
      }
      if (!file.key.startsWith(folder)) {
        rows.push({ ...base, included: false, reason: DsrExportFileReasons.OUTSIDE_STORE })
        continue
      }
      if (attachments.length >= ComplianceConfig.DSR_EXPORT_MAX_FILES) {
        throw new DsrExportTooLargeError()
      }
      const head = await deps.head(file.key)
      if (head === null) {
        rows.push({ ...base, included: false, reason: DsrExportFileReasons.NOT_AVAILABLE })
        continue
      }
      index += 1
      const entry = dsrFileEntryName(index, file.filename)
      attachments.push({ entry, key: file.key, size: head.contentLength })
      rows.push({ ...base, included: true, entry })
    }
    if (STANDING.includes(document.status)) {
      for (const kind of REQUIRED_KINDS) {
        if (!rows.some(row => row['kind'] === kind && row['included'] === true)) {
          throw new DsrSellerEvidencePendingError()
        }
      }
    }
  }
  if (
    attachments.reduce((sum, attachment) => sum + attachment.size, 0) >
    ComplianceConfig.DSR_EXPORT_MAX_ZIP_BYTES
  ) {
    throw new DsrExportTooLargeError()
  }

  // A seal that does not open fails the whole export (retried, then back to review): a file that leaves out a purchase would pass for the whole
  const purchaseRows = purchases.map(purchase => {
    const seller = deps.open(
      purchase.sellerEncrypted,
      excludedSubjectSellerAad(organizationId, purchase.id)
    )
    return {
      id: purchase.id,
      purchasedOn: purchase.purchasedOn,
      seller: {
        documentType: purchase.sellerDocumentType,
        documentNumber:
          typeof seller['documentNumber'] === 'string' ? seller['documentNumber'] : null,
        name: typeof seller['name'] === 'string' ? seller['name'] : null
      },
      documentSeries: purchase.documentSeries,
      generationCode: purchase.generationCode,
      amountCents: purchase.amountCents,
      vatWithheldCents: purchase.vatWithheldCents,
      incomeTaxWithheldCents: purchase.incomeTaxWithheldCents,
      operationType: purchase.operationType,
      createdAt: purchase.createdAt,
      concepts: purchase.lines.map(line => ({
        lineNo: line.lineNo,
        description: line.description,
        kind: line.kind,
        amountCents: line.amountCents
      })),
      // A voided record is in the file, marked: the seller is told it was invalidated, not given a record that looks alive
      voided:
        purchase.void === null ? null : { reason: purchase.void.reason, at: purchase.void.voidedAt }
    }
  })
  const documentRows = documents.map(document => ({
    id: document.id,
    purchaseId: document.purchaseId,
    documentType: document.documentType,
    status: document.status,
    number: document.externalNumber ?? document.correlative ?? document.sequenceNumber,
    currency: document.currency,
    totalCents: document.totalCents,
    taxCents: document.taxCents,
    issuedAt: document.issuedAt,
    voidedAt: document.voidedAt,
    createdAt: document.createdAt,
    // Bound to its document and its organization: it opens with them (Step 7.3-S18)
    receiver: fiscalRecordOf(
      deps.open(document.receiverEncrypted, fiscalDocumentReceiverAad(organizationId, document.id))
    ),
    lines: linesOf(document.linesSnapshot),
    totals: totalsOf(document.linesSnapshot),
    files: fileRows.get(document.id) ?? []
  }))

  const files: DsrExportFile[] = [
    { name: 'purchases.json', json: purchaseRows },
    { name: 'documents.json', json: documentRows }
  ]
  return {
    files,
    attachments,
    counts: {
      purchases: purchases.length,
      concepts: purchases.reduce((sum, purchase) => sum + purchase.lines.length, 0),
      documents: documents.length,
      files: attachments.length
    }
  }
}
