import { createHash } from 'node:crypto'

import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import {
  CredentialCipher,
  excludedSubjectSellerAad,
  fiscalDocumentPayloadAad,
  REFUSE_FORMAT_1
} from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import {
  FiscalAnnexDigestMarks,
  FiscalAnnexInvoiceStates,
  type FiscalAnnexInvoiceState,
  FiscalAnnexLimits,
  FiscalAnnexNotices,
  FiscalAnnexRefusals,
  excludedSubjectInvoicesStamp,
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalLimits,
  PurchaseLimits,
  SealedValueKind
} from '@platform/core/domain'
import {
  ErrorCodes,
  HttpStatusCodes,
  PlatformException,
  errorName,
  resourceConflict,
  resourceNotFound
} from '@platform/core/errors'
import {
  FiscalAnnexError,
  type FiscalAnnexDocument,
  type FiscalAnnexExcludedSubjectInvoice,
  type FiscalAnnexExcludedSubjectPurchase,
  type FiscalAnnexExporter,
  type FiscalAnnexFile,
  type FiscalAnnexPeriod,
  type FiscalAnnexPurchase
} from '@platform/fiscal/sdk'

import { type AnnexPaging, eachAnnexPage } from './fiscal-annex-pages'
import { splitReceiptLines } from './fiscal-annex-purchase-lines'
import { FiscalProviderRegistry } from './fiscal-provider.registry'
import { fiscalDocumentUuid } from './fiscal-rules'
import { record, toJson } from './json'
import { openSealed, rethrowUnlessUnreadable } from './sealed-open'

export type { FiscalAnnexFile } from '@platform/fiscal/sdk'

// What the service gives back: the file and, for an annex made from the receipts of purchases, a digest of the documents it was made from
// (their ids and the instant each was last written), so the audit row can say later whether a document changed after the file was taken
export interface FiscalAnnexResult extends FiscalAnnexFile {
  readonly sourcesSha256?: string
  // The same digests receipt by receipt (the constancia of an export keeps them: ids and digests, never a row)
  readonly sourceDigests?: readonly FiscalAnnexSourceDigest[]
  // The same for the annex 5, record by record (D20b-3): the digest of what decided the place of each purchase from an excluded subject
  readonly purchaseDigests?: readonly FiscalAnnexPurchaseDigest[]
}

// One record of the annex 5 as the constancia keeps it: ids, states and digests, never the seller or a figure
export interface FiscalAnnexPurchaseDigest {
  readonly purchaseId: string
  readonly sha256: string
  // Always true today (every record of the month goes into the file); the column stays for the void record of D20b-3 PR2, which leaves a record out of a later export. Nothing reads it as a refusal
  readonly included: boolean
  readonly invoiceState: FiscalAnnexInvoiceState
  readonly invoiceDocumentId: string | null
  // The state of the live invoice 14 when the file was read (see `excludedSubjectInvoicesStamp`), or '-' when there is none: the export checks it
  // again under its lock
  readonly invoiceStamp: string
}

export interface FiscalAnnexSourceDigest {
  readonly receiptId: string
  readonly sha256: string
  // Whether the receipt went into the file (false: left out on purpose, or with no document and no credit)
  readonly included: boolean
  // When its document was last written (an ISO instant), or '-' when it has none: the export checks it again under its lock
  readonly documentStamp: string
}

const DAY_MS = 24 * 60 * 60 * 1000

// The annexes of the periodic return of the country of the issuer's provider (D4a): the file of a month made from the documents the
// provider accepted for the ORGANIZATION (every store: a declaration is the organization's, never a store's). Core only reads the documents
// and opens their sealed copy; which month a document belongs to, which column holds what and how the file is written are the provider's
// (`FiscalAnnexExporter`). The file holds customer data (tax numbers and names), so it is made in the request that asked for it and
// handed back to it: nothing of it is stored, cached or logged, and a document that cannot be read refuses the file, never leaves a hole.
@Injectable()
export class FiscalAnnexService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: CredentialCipher,
    private readonly logger: PinoLogger,
    private readonly jobContext: JobContext,
    private readonly registry: FiscalProviderRegistry
  ) {
    this.logger.setContext(FiscalAnnexService.name)
  }

  // Each read is one short unit in the context of the whole organization (RLS reads the rows of every store of it)
  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganizationOrRequest(organizationId, work, {
      maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
      timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
    })
  }

  // The file of one annex of a month, or a 404 when the issuer's provider has no such annex (or the organization has no issuer). One export of a
  // month at a time per organization is the caller's: `FiscalAnnexExportService` holds the lock of the database around this read
  async build(
    organizationId: string,
    annexId: string,
    period: FiscalAnnexPeriod
  ): Promise<FiscalAnnexResult> {
    return this.buildOnce(organizationId, annexId, period)
  }

  private async buildOnce(
    organizationId: string,
    annexId: string,
    period: FiscalAnnexPeriod
  ): Promise<FiscalAnnexResult> {
    const issuer = await this.unit(organizationId, () =>
      this.prisma.client.fiscalIssuer.findUnique({
        where: { organizationId },
        select: { providerId: true }
      })
    )
    if (issuer === null) throw resourceNotFound('fiscal annex')
    const provider = this.registry.find(issuer.providerId)
    const exporter = provider?.annexes
    if (exporter === undefined || !exporter.ids.includes(annexId)) {
      throw resourceNotFound('fiscal annex')
    }
    if (exporter.excludedSubjectIds?.includes(annexId) === true) {
      return this.buildExcludedSubject(organizationId, exporter, annexId, period)
    }
    const purchaseAnnex = exporter.purchaseIds?.includes(annexId) === true
    const documents = purchaseAnnex
      ? []
      : await this.documentsAround(organizationId, issuer.providerId, period)
    const read = purchaseAnnex ? await this.purchasesOf(organizationId, period) : null
    try {
      const file = purchaseAnnex
        ? (exporter.buildPurchases?.(annexId, period, read?.purchases ?? []) ?? null)
        : exporter.build(annexId, period, documents)
      if (file === null) throw resourceNotFound('fiscal annex')
      if (read === null) return file
      return {
        ...file,
        notices: read.notices,
        sourcesSha256: read.sourcesSha256,
        sourceDigests: read.sourceDigests
      }
    } catch (error) {
      if (error instanceof FiscalAnnexError) {
        throw resourceConflict('the annex cannot be made from the documents of the month', {
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code: error.code,
          ...(error.refs.length === 0 ? {} : refsOf(error.refs))
        })
      }
      throw error
    }
  }

  // The annex 5: the purchases from excluded subjects whose day is in the month. Their record is immutable (a trigger), so nothing can move
  // under the file after it is read, and the digest of what it was read from is enough for the audit row. The sealed seller is opened here
  // and only here, after the cap on the count (no seller is opened for a month that is refused as too large), and never reaches a log, an
  // error, a refusal or a notice: a seller that no key opens refuses the month by the id of the purchase.
  private async buildExcludedSubject(
    organizationId: string,
    exporter: FiscalAnnexExporter,
    annexId: string,
    period: FiscalAnnexPeriod
  ): Promise<FiscalAnnexResult> {
    const from = new Date(Date.UTC(period.year, period.month - 1, 1))
    const until = new Date(Date.UTC(period.year, period.month, 1))
    if (from.getTime() - DAY_MS > Date.now()) {
      throw new PlatformException(
        ErrorCodes.VALIDATION_FAILED,
        'the month has not started',
        HttpStatusCodes.BAD_REQUEST
      )
    }
    // The cap first, on the count alone: no seller is opened for a month that is too large for a file, however many pages it has
    const total = await this.unit(organizationId, () =>
      this.prisma.client.excludedSubjectPurchase.count({
        where: { organizationId, purchasedOn: { gte: from, lt: until } }
      })
    )
    if (total > FiscalAnnexLimits.MAX_DOCUMENTS) {
      throw new PlatformException(
        ErrorCodes.EXPORT_TOO_LARGE,
        'the annex would be made from more documents than one file: narrow the month',
        HttpStatusCodes.BAD_REQUEST
      )
    }
    const purchases: FiscalAnnexExcludedSubjectPurchase[] = []
    const purchaseDigests: FiscalAnnexPurchaseDigest[] = []
    const sources: string[] = []
    const unreadable: string[] = []
    await this.eachPage(
      organizationId,
      paging =>
        this.prisma.client.excludedSubjectPurchase.findMany({
          where: { organizationId, purchasedOn: { gte: from, lt: until } },
          orderBy: { id: 'asc' },
          ...paging,
          select: {
            id: true,
            purchasedOn: true,
            sellerDocumentType: true,
            sellerEncrypted: true,
            sellerErasedAt: true,
            documentSeries: true,
            generationCode: true,
            amountCents: true,
            vatWithheldCents: true,
            operationType: true,
            expenseClass: true,
            sector: true,
            costType: true,
            // A voided record (D20b-3) stays in the table and in the digests, and leaves the file: the one that was exported before goes out
            // as `removed_since_export` of the next export
            void: { select: { id: true } }
          }
        }),
      async page => {
        const invoices = await this.invoicesOf(
          organizationId,
          exporter,
          page.map(row => row.id)
        )
        for (const row of page) {
          const invoice = invoices.get(row.id) ?? NO_INVOICE
          const voided = row.void !== null
          const source = [
            row.id,
            row.purchasedOn.toISOString().slice(0, 10),
            row.sellerDocumentType,
            row.documentSeries ?? '-',
            row.generationCode ?? '-',
            row.amountCents,
            row.vatWithheldCents,
            row.operationType,
            row.expenseClass,
            row.sector,
            row.costType,
            invoice.digest,
            // Only a voided record carries the mark: what was digested before the void existed is unchanged for every other record
            ...(voided ? [FiscalAnnexDigestMarks.VOIDED] : [])
          ].join('|')
          sources.push(source)
          purchaseDigests.push({
            purchaseId: row.id,
            sha256: createHash('sha256').update(source).digest('hex'),
            included: !voided,
            invoiceState: invoice.invoice.state,
            invoiceDocumentId: invoice.documentId,
            invoiceStamp: invoice.stamp
          })
          // A voided record is not declared: its seller is not even opened (a key that no longer opens it must not refuse the month)
          if (voided) continue
          // An erased seller cannot be declared: the month is told as unreadable, with no error in the log (the seal is empty on purpose)
          const seller =
            row.sellerErasedAt == null
              ? this.openedSeller(organizationId, row.id, row.sellerEncrypted)
              : null
          if (seller === null) {
            unreadable.push(row.id)
            continue
          }
          purchases.push({
            purchaseId: row.id,
            purchasedOn: row.purchasedOn.toISOString().slice(0, 10),
            sellerDocumentType: row.sellerDocumentType,
            sellerDocumentNumber: seller.documentNumber,
            sellerName: seller.name,
            documentSeries: row.documentSeries,
            generationCode: row.generationCode,
            invoice: invoice.invoice,
            amountCents: row.amountCents,
            vatWithheldCents: row.vatWithheldCents,
            operationType: row.operationType,
            expenseClass: row.expenseClass,
            sector: row.sector,
            costType: row.costType
          })
        }
      }
    )
    if (unreadable.length > 0) {
      throw resourceConflict('the annex cannot be made from the purchases of the month', {
        reason: FiscalConflictReasons.ANNEX_REFUSED,
        code: FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_UNREADABLE,
        ...refsOf(unreadable)
      })
    }
    try {
      const file = exporter.buildExcludedSubjectPurchases?.(annexId, period, purchases) ?? null
      if (file === null) throw resourceNotFound('fiscal annex')
      sources.sort()
      return {
        ...file,
        sourcesSha256: createHash('sha256').update(sources.join('\n')).digest('hex'),
        purchaseDigests
      }
    } catch (error) {
      if (error instanceof FiscalAnnexError) {
        throw resourceConflict('the annex cannot be made from the purchases of the month', {
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code: error.code,
          ...(error.refs.length === 0 ? {} : refsOf(error.refs))
        })
      }
      throw error
    }
  }

  // The live invoice `14` of each record of a page (the partial unique index `uq_fiscal_documents_live_purchase` allows one that is not voided per
  // record, so the order of the rows never decides which one is read), by the id of the record, read in one query for the page. Every store (a return is the
  // organization's), never a voided one (it leaves room for another), and one that is not final is PENDING and never taken as accepted: not
  // accepted, or accepted with an invalidation sent and not answered, or refused. Of the document only the seal and the code leave this
  // method, picked by the provider; the code comes from the stable id of the document, so the sealed copy (which holds the seller) is never
  // opened here and `providerData` (which may hold the signed document) never goes further than this function.
  private async invoicesOf(
    organizationId: string,
    exporter: FiscalAnnexExporter,
    purchaseIds: readonly string[]
  ): Promise<Map<string, InvoiceRead>> {
    const found = new Map<string, InvoiceRead>()
    if (purchaseIds.length === 0) return found
    const documents = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findMany({
        where: {
          organizationId,
          kind: FiscalDocumentKind.PURCHASE,
          purchaseId: { in: [...purchaseIds] },
          status: { notIn: [FiscalDocumentStatus.VOIDED, FiscalDocumentStatus.ABANDONED] }
        },
        select: {
          id: true,
          purchaseId: true,
          status: true,
          providerData: true,
          voidClaimKey: true,
          voidEventCode: true,
          replacesDocumentId: true,
          issuedAt: true,
          createdAt: true
        }
      })
    )
    // A record has ONE live invoice, or TWO while a substitute made first stands beside the original (the authority holds the original as
    // valid until it is invalidated): the original is the one declared, whatever the order the rows were read in, and the stamp covers both
    const byPurchase = new Map<string, typeof documents>()
    for (const document of documents) {
      if (document.purchaseId === null) continue
      byPurchase.set(document.purchaseId, [
        ...(byPurchase.get(document.purchaseId) ?? []),
        document
      ])
    }
    for (const [purchaseId, group] of byPurchase) {
      // Two live rows always include the original; with none (a repair of the data) the lowest id is declared, so the choice never depends on the
      // order the rows were read in
      const document =
        group.find(row => row.replacesDocumentId === null) ??
        [...group].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
      if (document === undefined) continue
      const replacementPending = group.length > 1
      const stamp = excludedSubjectInvoicesStamp(group)
      const final =
        (document.status as FiscalDocumentStatus) === FiscalDocumentStatus.ACCEPTED &&
        document.voidClaimKey === null &&
        document.voidEventCode === null
      if (!final) {
        found.set(purchaseId, {
          invoice: {
            state: FiscalAnnexInvoiceStates.PENDING,
            seal: null,
            generationCode: null,
            issuedAt: null
          },
          digest: `${FiscalAnnexInvoiceStates.PENDING}:${group
            .map(row => row.id)
            .sort()
            .join(',')}`,
          documentId: document.id,
          stamp
        })
        continue
      }
      const reference = exporter.excludedSubjectInvoiceReference?.(
        document.providerData === null ? null : record(toJson(document.providerData)),
        fiscalDocumentUuid(organizationId, document.id)
      ) ?? { seal: null, generationCode: null, issuedAt: null }
      found.set(purchaseId, {
        invoice: {
          state: FiscalAnnexInvoiceStates.ACCEPTED,
          ...reference,
          issuedAt: document.issuedAt ?? document.createdAt,
          ...(replacementPending ? { replacementPending } : {})
        },
        digest: [
          FiscalAnnexInvoiceStates.ACCEPTED,
          document.id,
          reference.seal ?? '-',
          reference.generationCode ?? '-',
          (document.issuedAt ?? document.createdAt).toISOString(),
          // Only a record with a substitute carries the mark: what was digested before it existed is unchanged for every other record
          ...(replacementPending ? [group.length] : [])
        ].join(':'),
        documentId: document.id,
        stamp
      })
    }
    return found
  }

  // The name and the number of the seller of a purchase, or null when no key opens it or it is not what was sealed. Nothing of the error is kept
  private openedSeller(
    organizationId: string,
    purchaseId: string,
    sealed: Uint8Array
  ): { documentNumber: string; name: string } | null {
    try {
      const { documentNumber, name } = this.cipher.openRotating(
        sealed,
        excludedSubjectSellerAad(organizationId, purchaseId),
        REFUSE_FORMAT_1
      ).credentials
      if (typeof documentNumber === 'string' && typeof name === 'string') {
        return { documentNumber, name }
      }
      this.logger.error({ purchaseId }, 'the sealed seller of a purchase has not the shape sealed')
      return null
    } catch (error) {
      // The name of the error and the id of the row, never what was sealed
      this.logger.error(
        { errorName: errorName(error), purchaseId },
        'the sealed seller of a purchase from an excluded subject cannot be opened'
      )
      return null
    }
  }

  // The accepted and the voided documents issued or voided around the month, opened, in order of id, a page at a time. The window is wider
  // than the month because the month is the provider's (its civil time): the provider keeps what belongs to it.
  private async documentsAround(
    organizationId: string,
    providerId: string,
    period: FiscalAnnexPeriod
  ): Promise<FiscalAnnexDocument[]> {
    // A month that has not started is no declaration (an empty file that looks like one): the current month may be asked for, partial
    if (Date.UTC(period.year, period.month - 1, 1) - DAY_MS > Date.now()) {
      throw new PlatformException(
        ErrorCodes.VALIDATION_FAILED,
        'the month has not started',
        HttpStatusCodes.BAD_REQUEST
      )
    }
    const pad = FiscalAnnexLimits.WINDOW_PAD_DAYS * DAY_MS
    const window = {
      gte: new Date(Date.UTC(period.year, period.month - 1, 1) - pad),
      lt: new Date(Date.UTC(period.year, period.month, 1) + pad)
    }
    const documents: FiscalAnnexDocument[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.unit(organizationId, () =>
        this.prisma.client.fiscalDocument.findMany({
          where: {
            organizationId,
            providerId,
            status: { in: [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED] },
            // An accepted row with no issue instant is read by the day it was made
            OR: [{ issuedAt: window }, { voidedAt: window }, { issuedAt: null, createdAt: window }]
          },
          orderBy: { id: 'asc' },
          take: FiscalAnnexLimits.PAGE_SIZE,
          ...(after === undefined ? {} : { cursor: { id: after }, skip: 1 }),
          select: {
            id: true,
            documentType: true,
            externalNumber: true,
            providerData: true,
            builtPayloadEncrypted: true,
            issuedAt: true,
            voidedAt: true,
            createdAt: true
          }
        })
      )
      // Before the pages are opened: the memory the file takes never goes past the cap
      if (documents.length + page.length > FiscalAnnexLimits.MAX_DOCUMENTS) {
        throw new PlatformException(
          ErrorCodes.EXPORT_TOO_LARGE,
          'the annex would be made from more documents than one file: narrow the month',
          HttpStatusCodes.BAD_REQUEST
        )
      }
      for (const row of page) {
        // A document accepted always has its sealed copy: one that cannot be opened refuses the file (a declaration with a hole is wrong)
        const payload = this.opened(organizationId, row.id, row.builtPayloadEncrypted)
        documents.push({
          documentType: row.documentType,
          externalNumber: row.externalNumber,
          providerData: row.providerData === null ? null : record(toJson(row.providerData)),
          payload,
          issuedAt: row.issuedAt ?? row.createdAt,
          voidedAt: row.voidedAt
        })
      }
      const last = page.at(-1)
      if (page.length < FiscalAnnexLimits.PAGE_SIZE || last === undefined) return documents
      after = last.id
    }
  }

  // The receipts of the purchases that arrived in the month, in the organization (every store: a return is the organization's), read a page
  // at a time and never past the cap. A receipt is declared when the supplier's document was written for it; one marked as left out, or one with no
  // document that credits no tax, is only counted; any other is a refusal that lists how many and the first ones, so the staff completes them.
  private async purchasesOf(
    organizationId: string,
    period: FiscalAnnexPeriod
  ): Promise<{
    purchases: FiscalAnnexPurchase[]
    notices: Record<string, number>
    sourcesSha256: string
    sourceDigests: FiscalAnnexSourceDigest[]
  }> {
    const from = new Date(Date.UTC(period.year, period.month - 1, 1))
    const until = new Date(Date.UTC(period.year, period.month, 1))
    // A month that has not started is no declaration: the same rule as for the documents
    if (from.getTime() - DAY_MS > Date.now()) {
      throw new PlatformException(
        ErrorCodes.VALIDATION_FAILED,
        'the month has not started',
        HttpStatusCodes.BAD_REQUEST
      )
    }
    const purchases: FiscalAnnexPurchase[] = []
    const sources: string[] = []
    const sourceDigests: FiscalAnnexSourceDigest[] = []
    const missing: string[] = []
    const inconsistent: string[] = []
    const notices: Record<string, number> = {}
    const count = (code: string): void => {
      notices[code] = (notices[code] ?? 0) + 1
    }
    await this.eachPage(
      organizationId,
      paging =>
        this.prisma.client.purchaseReceipt.findMany({
          where: { organizationId, receivedOn: { gte: from, lt: until } },
          orderBy: { id: 'asc' },
          ...paging,
          select: {
            id: true,
            receivedOn: true,
            supplierDocumentNumber: true,
            taxCreditable: true,
            subtotalCents: true,
            taxCents: true,
            supplier: { select: { name: true, taxId: true } },
            lines: { select: { subtotalCents: true, taxCents: true } },
            document: {
              select: {
                issuedOn: true,
                documentClass: true,
                documentType: true,
                generationCode: true,
                purchaseOrigin: true,
                expenseClass: true,
                sector: true,
                costType: true,
                annexExclusion: true,
                updatedAt: true
              }
            }
          }
        }),
      page => {
        for (const row of page) {
          const doc = row.document
          // The digest covers every receipt of the month with what decides its place in the file (the document and when it was written, the
          // mark, the money, the supplier), the ones left out too, so any change after a file was taken makes another digest
          const source = [
            row.id,
            doc?.updatedAt.toISOString() ?? '-',
            doc?.annexExclusion ?? '-',
            row.subtotalCents,
            row.taxCents,
            row.supplier.name,
            row.supplier.taxId ?? '-'
          ].join('|')
          sources.push(source)
          const digest: FiscalAnnexSourceDigest = {
            receiptId: row.id,
            sha256: createHash('sha256').update(source).digest('hex'),
            included: false,
            documentStamp: doc?.updatedAt.toISOString() ?? '-'
          }
          sourceDigests.push(digest)
          if (doc?.annexExclusion != null) {
            count(FiscalAnnexNotices.LEFT_OUT)
            if (row.supplierDocumentNumber !== null)
              count(FiscalAnnexNotices.LEFT_OUT_WITH_DOCUMENT)
            continue
          }
          if (doc === null) {
            if (row.supplierDocumentNumber === null && !row.taxCreditable && row.taxCents === 0) {
              count(FiscalAnnexNotices.NO_DOCUMENT_NO_CREDIT)
            } else {
              missing.push(row.id)
            }
            continue
          }
          if (doc.issuedOn === null || doc.documentClass === null || doc.documentType === null) {
            missing.push(row.id)
            continue
          }
          // The lines are what the ledger posted: they add up to the receipt, or the receipt is not read
          const split = splitReceiptLines(row.lines, row)
          if (split === null) {
            inconsistent.push(row.id)
            continue
          }
          const day = (date: Date): string => date.toISOString().slice(0, 10)
          sourceDigests[sourceDigests.length - 1] = { ...digest, included: true }
          purchases.push({
            receiptId: row.id,
            receivedOn: day(row.receivedOn),
            supplierName: row.supplier.name,
            supplierTaxId: row.supplier.taxId,
            documentNumber: row.supplierDocumentNumber,
            taxCreditable: row.taxCreditable,
            taxedBaseCents: split.taxedBaseCents,
            taxedLines: split.taxedLines,
            taxCents: split.taxCents,
            exemptBaseCents: split.exemptBaseCents,
            document: {
              issuedOn: day(doc.issuedOn),
              receivedOn: day(row.receivedOn),
              documentClass: doc.documentClass,
              documentType: doc.documentType,
              generationCode: doc.generationCode,
              documentNumber: row.supplierDocumentNumber,
              origin: doc.purchaseOrigin ?? '',
              expenseClass: doc.expenseClass ?? '',
              sector: doc.sector ?? '',
              costType: doc.costType ?? ''
            }
          })
        }
      }
    )
    for (const [code, ids] of [
      [FiscalAnnexRefusals.PURCHASE_DOCUMENT_MISSING, missing],
      [FiscalAnnexRefusals.PURCHASE_LINES_INCONSISTENT, inconsistent]
    ] as const) {
      if (ids.length > 0) {
        throw resourceConflict('the annex cannot be made from the receipts of the month', {
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code,
          ...refsOf(ids)
        })
      }
    }
    sources.sort()
    return {
      purchases,
      notices,
      sourcesSha256: createHash('sha256').update(sources.join('\n')).digest('hex'),
      sourceDigests
    }
  }

  // The pages of a query by id (see `eachAnnexPage`), each read in one unit of the organization
  private eachPage<T extends { id: string }>(
    organizationId: string,
    fetch: (paging: AnnexPaging) => Promise<T[]>,
    onPage: (page: T[]) => void | Promise<void>
  ): Promise<void> {
    return eachAnnexPage(paging => this.unit(organizationId, () => fetch(paging)), onPage)
  }

  private opened(
    organizationId: string,
    documentId: string,
    sealed: Uint8Array | null
  ): Record<string, unknown> {
    // A copy that cannot be opened is handed over as an empty one: the provider refuses the month if the document belongs to it (a
    // declaration with a hole is wrong) and ignores it if it belongs to a neighbouring month the window read
    if (sealed === null) return {}
    let payload: Record<string, unknown>
    try {
      payload = openSealed(
        this.cipher,
        this.logger,
        sealed,
        SealedValueKind.BUILT_PAYLOAD,
        { documentId },
        false,
        fiscalDocumentPayloadAad(organizationId, documentId)
      )
    } catch (error) {
      rethrowUnlessUnreadable(error)
      return {}
    }
    return payload['unreadable'] === true ? {} : record(toJson(payload))
  }
}

// The invoice `14` of a record as the annex reads it: what the provider declares, its digest and what the constancia keeps
interface InvoiceRead {
  readonly invoice: FiscalAnnexExcludedSubjectInvoice
  readonly digest: string
  readonly documentId: string | null
  readonly stamp: string
}

// A record with no invoice `14` (or only a voided one)
const NO_INVOICE: InvoiceRead = {
  invoice: {
    state: FiscalAnnexInvoiceStates.NONE,
    seal: null,
    generationCode: null,
    issuedAt: null
  },
  digest: FiscalAnnexInvoiceStates.NONE,
  documentId: null,
  stamp: '-'
}

// How many receipts a refusal names and the first ones by id: an id is no personal data, so the staff can find them, and the list is
// bounded so an answer never carries a month
const refsOf = (ids: readonly string[]): { count: number; ids: string[] } => ({
  count: ids.length,
  ids: [...ids].sort().slice(0, PurchaseLimits.ANNEX_MISSING_LISTED)
})
