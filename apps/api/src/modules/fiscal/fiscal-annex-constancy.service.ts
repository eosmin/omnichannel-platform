import { Injectable } from '@nestjs/common'

import { JobContext, PrismaService } from '@platform/core/database'
import {
  FiscalAnnexLimits,
  FiscalAnnexLocks,
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalLimits,
  excludedSubjectInvoicesStamp
} from '@platform/core/domain'
import { resourceConflict } from '@platform/core/errors'
import type { FiscalAnnexResult } from '@platform/fiscal/runtime'

import { movedSince, movedSincePurchases } from './fiscal-annex-constancy'

export interface AnnexConstancy {
  // The id of the constancia that was written
  readonly exportId: string
  // What moved since the last export of the same month, counted (never named): empty on the first export of a month
  readonly notices: Record<string, number>
}

// The constancia of an exported annex of purchases (D4b-2): which receipts of the month the file held, with the digest of what decided the
// place of each one (ids and digests, never a row, a name or a figure). It makes the document of a receipt that an export held a thing that
// cannot change quietly (the purchases refuse it, see `PurchaseReceivingService`) and it tells the accountant, on exporting the month again,
// how many receipts changed, came in or went out of the file since the last time. It is written in the same unit as the lock that the change
// of a document takes, so a change cannot pass the check between the read of the file and the write of its constancia. That holds for the
// receipts only: for the annex 5 the records and the invoice `14` are written by routes and jobs that do not take this lock, so the check is made
// again under it and narrows the race without closing it (the next export of the month shows what moved after it: `changed_since_export`).
@Injectable()
export class FiscalAnnexConstancyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext
  ) {}

  // Nothing is kept for an annex that is not made from receipts: it returns null
  async record(
    organizationId: string,
    annexId: string,
    period: { year: number; month: number },
    userId: string,
    file: FiscalAnnexResult,
    contentSha256: string
  ): Promise<AnnexConstancy | null> {
    const digests = file.sourceDigests
    const purchaseDigests = file.purchaseDigests
    const sourcesSha256 = file.sourcesSha256
    if (sourcesSha256 === undefined || (digests === undefined && purchaseDigests === undefined)) {
      return null
    }
    return this.jobContext.inOrganization(
      organizationId,
      async () => {
        const client = this.prisma.client
        // The same named lock as lockScope (finance.support) takes, written here on the client of the unit
        const scope = FiscalAnnexLocks.constancy(organizationId)
        await client.$queryRaw`
          SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))) AS lock`
        // The file was read before this lock: a document written since (it was not held yet, so nothing refused it) would make a file that does
        // not match the books, and a constancia that says it does. The stamps of the read are checked again and the file is not handed over
        if (digests !== undefined)
          await this.assertReceiptsUnchanged(client, organizationId, period, digests)
        if (purchaseDigests !== undefined) {
          await this.assertRecordsUnchanged(client, organizationId, period, purchaseDigests)
        }
        const last = await client.fiscalAnnexExport.findFirst({
          where: { organizationId, annexId, year: period.year, month: period.month },
          orderBy: [{ exportedAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            contentSha256: true,
            sourcesSha256: true,
            items: { select: { receiptId: true, sourceSha256: true } },
            purchaseItems: { select: { purchaseId: true, sourceSha256: true, included: true } }
          }
        })
        const notices =
          last === null
            ? {}
            : purchaseDigests === undefined
              ? movedSince(last.items, digests ?? [])
              : movedSincePurchases(last.purchaseItems, purchaseDigests)
        // The same file made from the same documents as the last export of the month: that constancia already says it. Nothing is written (the
        // rows are append-only and have no bound, so exporting again and again would only grow them) and its id is the one handed back
        if (
          last !== null &&
          last.contentSha256 === contentSha256 &&
          last.sourcesSha256 === sourcesSha256
        ) {
          return { exportId: last.id, notices }
        }
        const created = await client.fiscalAnnexExport.create({
          data: {
            organizationId,
            annexId,
            year: period.year,
            month: period.month,
            rowCount: file.rows,
            contentSha256,
            sourcesSha256,
            exportedBy: userId
          },
          select: { id: true }
        })
        if (digests !== undefined && digests.length > 0) {
          await client.fiscalAnnexExportItem.createMany({
            data: digests.map(digest => ({
              organizationId,
              exportId: created.id,
              receiptId: digest.receiptId,
              sourceSha256: digest.sha256,
              included: digest.included
            }))
          })
        }
        if (purchaseDigests !== undefined && purchaseDigests.length > 0) {
          await client.fiscalAnnexExportPurchaseItem.createMany({
            data: purchaseDigests.map(digest => ({
              organizationId,
              exportId: created.id,
              purchaseId: digest.purchaseId,
              sourceSha256: digest.sha256,
              invoiceState: digest.invoiceState,
              invoiceDocumentId: digest.invoiceDocumentId,
              included: digest.included
            }))
          })
        }
        return { exportId: created.id, notices }
      },
      { maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS, timeout: FiscalLimits.CONTEXT_TIMEOUT_MS }
    )
  }

  // The receipts of the month as the file read them: the document of each was last written when the file saw it, and no receipt came in
  private async assertReceiptsUnchanged(
    client: PrismaService['client'],
    organizationId: string,
    period: { year: number; month: number },
    digests: NonNullable<FiscalAnnexResult['sourceDigests']>
  ): Promise<void> {
    const from = new Date(Date.UTC(period.year, period.month - 1, 1))
    const until = new Date(Date.UTC(period.year, period.month, 1))
    const written = await client.purchaseReceiptDocument.findMany({
      where: { organizationId, receipt: { receivedOn: { gte: from, lt: until } } },
      select: { receiptId: true, updatedAt: true }
    })
    const stamps = new Map(written.map(row => [row.receiptId, row.updatedAt.toISOString()]))
    // A receipt that came into the month after the file was read has no digest to compare: the count of the month says so
    const total = await client.purchaseReceipt.count({
      where: { organizationId, receivedOn: { gte: from, lt: until } }
    })
    if (total !== digests.length) throw this.sourceChanged()
    if (digests.some(digest => (stamps.get(digest.receiptId) ?? '-') !== digest.documentStamp)) {
      throw this.sourceChanged()
    }
  }

  // The records of the annex 5 of the month as the file read them. They are immutable, so what can move between the read and this lock is the
  // set of the month (a record added) and the live invoice `14` of each (made, accepted, held by an invalidation, voided): both are checked
  // again, and the file is not handed over when either differs
  private async assertRecordsUnchanged(
    client: PrismaService['client'],
    organizationId: string,
    period: { year: number; month: number },
    digests: NonNullable<FiscalAnnexResult['purchaseDigests']>
  ): Promise<void> {
    const from = new Date(Date.UTC(period.year, period.month - 1, 1))
    const until = new Date(Date.UTC(period.year, period.month, 1))
    const total = await client.excludedSubjectPurchase.count({
      where: { organizationId, purchasedOn: { gte: from, lt: until } }
    })
    if (total !== digests.length) throw this.sourceChanged()
    for (let at = 0; at < digests.length; at += FiscalAnnexLimits.PAGE_SIZE) {
      const chunk = digests.slice(at, at + FiscalAnnexLimits.PAGE_SIZE)
      // A record voided after the file was read (the void takes this same lock, so none is written from here on): the file still holds it
      const voided = await client.excludedSubjectPurchaseVoid.findMany({
        where: { organizationId, purchaseId: { in: chunk.map(digest => digest.purchaseId) } },
        select: { purchaseId: true }
      })
      const nowVoided = new Set(voided.map(row => row.purchaseId))
      if (chunk.some(digest => nowVoided.has(digest.purchaseId) === digest.included)) {
        throw this.sourceChanged()
      }
      const live = await client.fiscalDocument.findMany({
        where: {
          organizationId,
          kind: FiscalDocumentKind.PURCHASE,
          purchaseId: { in: chunk.map(digest => digest.purchaseId) },
          status: { notIn: [FiscalDocumentStatus.VOIDED, FiscalDocumentStatus.ABANDONED] }
        },
        select: {
          id: true,
          purchaseId: true,
          status: true,
          voidClaimKey: true,
          voidEventCode: true,
          replacesDocumentId: true,
          issuedAt: true
        }
      })
      // Every live invoice of a record (its substitute made first stands beside the original for a while), so one made after the file was
      // read changes the stamp and refuses the export
      const livePerPurchase = new Map<string, typeof live>()
      for (const document of live) {
        if (document.purchaseId === null) continue
        livePerPurchase.set(document.purchaseId, [
          ...(livePerPurchase.get(document.purchaseId) ?? []),
          document
        ])
      }
      const stamps = new Map(
        [...livePerPurchase].map(([purchaseId, group]) => [
          purchaseId,
          excludedSubjectInvoicesStamp(group)
        ])
      )
      if (chunk.some(digest => (stamps.get(digest.purchaseId) ?? '-') !== digest.invoiceStamp)) {
        throw this.sourceChanged()
      }
    }
  }

  private sourceChanged(): Error {
    return resourceConflict('the records of the month changed while the file was made', {
      reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED
    })
  }
}
