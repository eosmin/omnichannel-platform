import { Inject, Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  ComplianceConfig,
  DsrFailureCodes,
  DsrResourceTypes,
  newDsrExportPassword,
  SELLER_INDEX_KEY,
  type SellerIndexKey,
  sealDsrExportPassword
} from '@platform/core/compliance'
import { CredentialCipher } from '@platform/core/crypto'
import { JobContext, JobContextGoneError, PrismaService } from '@platform/core/database'
import { DAY_MS, DsrStatus, DsrType } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import { ExportContentTypes } from '@platform/core/exports'
import { StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { DsrExportTooLargeError } from './dsr-export-data'
import { streamDsrZip } from './dsr-export-zip'
import {
  collectSellerExport,
  DSR_SELLER_EXPORT_EXCLUDED,
  DSR_SELLER_EXPORT_NOTICE,
  DsrSellerEvidencePendingError,
  DsrSellerIndexIncompleteError
} from './dsr-seller-export-data'

// rls-context: the organizations are listed from `organizations` (a table row security never hides); every read and write of a request, a purchase and a
// document runs inside JobContext.inOrganization

const TYPE = DsrType.EXCLUDED_SUBJECT_SELLER
const ORGANIZATIONS_PAGE_SIZE = 500

export interface DsrSellerExportReport {
  exported: number
  returned: number
  purged: number
  failed: number
  skipped: number
}

// The failures that wait for the world and not for a person: the next night looks again, and only after the last try does the request go back to
// the reviewers (an evidence still being scanned, an index still being made)
const WAITING: readonly string[] = [
  DsrFailureCodes.EXPORT_EVIDENCE_PENDING,
  DsrFailureCodes.EXPORT_INDEX_INCOMPLETE
]

function failureCodeOf(error: unknown): { code: string; final: boolean } {
  if (error instanceof DsrExportTooLargeError) return { code: error.code, final: true }
  if (error instanceof DsrSellerEvidencePendingError) return { code: error.code, final: false }
  if (error instanceof DsrSellerIndexIncompleteError) return { code: error.code, final: false }
  return { code: DsrFailureCodes.EXPORT_FAILED, final: false }
}

// The export of an approved request for a seller's data (DSR-seller PR 2b) and the purge of the files that expired. The request belongs to the
// ORGANIZATION (no store), so the sweep goes organization by organization, in the context of each. It is taken like the export of a customer's
// request: ONE conditional UPDATE counts the try and takes the lease, then the work runs under the lock of the row and looks at everything again.
// Two differences, both on purpose: the request does NOT end here (the reviewer who closes it is the second person of the decision, and closing
// waits for the file), and no mail is sent (the request has no address: the reviewer hands the file over by another channel).
@Injectable()
export class DsrSellerExportRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly cipher: CredentialCipher,
    @Inject(SELLER_INDEX_KEY) private readonly indexKey: SellerIndexKey,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(DsrSellerExportRunner.name)
  }

  // `only` narrows the sweep to some organizations: the nightly job passes none (every organization), and a suite that shares its database with
  // others passes its own, so it never takes a request that is not its own
  async run(
    until: number = Number.POSITIVE_INFINITY,
    now: Date = new Date(),
    only?: readonly string[]
  ): Promise<DsrSellerExportReport> {
    const report: DsrSellerExportReport = {
      exported: 0,
      returned: 0,
      purged: 0,
      failed: 0,
      skipped: 0
    }
    for (const organizationId of only ?? (await this.organizationIds())) {
      if (Date.now() > until) break
      try {
        await this.sweepOrganization(organizationId, now, until, report)
      } catch (error) {
        if (error instanceof JobContextGoneError) continue
        report.failed += 1
        this.logger.error(
          { organizationId, errorName: errorName(error) },
          'the export of the seller requests could not enter an organization'
        )
      }
    }
    this.logger.info(report, 'the sweep of the seller data exports finished')
    return report
  }

  private async organizationIds(): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | undefined
    for (;;) {
      const page = await this.prisma.client.organization.findMany({
        select: { id: true },
        orderBy: { id: 'asc' },
        take: ORGANIZATIONS_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 })
      })
      ids.push(...page.map(row => row.id))
      if (page.length < ORGANIZATIONS_PAGE_SIZE) return ids
      cursor = page.at(-1)?.id
    }
  }

  private async sweepOrganization(
    organizationId: string,
    now: Date,
    until: number,
    report: DsrSellerExportReport
  ): Promise<void> {
    // Each phase on its own: one that fails must not keep the others (the legal deadline runs) from happening tonight
    const phase = async (work: () => Promise<void>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        if (error instanceof JobContextGoneError) throw error
        report.failed += 1
        this.logger.error(
          { organizationId, errorName: errorName(error) },
          'a phase of the export of the seller requests failed'
        )
      }
    }
    await phase(async () => {
      report.purged += await this.purgeExpired(organizationId, now)
    })
    await phase(async () => {
      report.returned += await this.returnExhausted(organizationId)
    })
    const candidates = await this.jobContext.inOrganization(organizationId, () =>
      this.candidatesOf(organizationId)
    )
    for (const requestId of candidates) {
      if (Date.now() > until) return
      await this.exportOne(organizationId, requestId, now, report)
    }
  }

  private leaseEnd(): Date {
    return new Date(Date.now() - ComplianceConfig.DSR_EXPORT_LEASE_MS)
  }

  private candidateWhere(organizationId: string) {
    return {
      organizationId,
      type: TYPE,
      status: DsrStatus.IN_PROGRESS,
      resultKey: null,
      sellerDocumentHash: { not: null }
    } as const
  }

  private candidatesOf(organizationId: string): Promise<string[]> {
    return this.prisma
      .transaction(tx =>
        tx.dataSubjectRequest.findMany({
          where: {
            ...this.candidateWhere(organizationId),
            exportAttempts: { lt: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS },
            OR: [{ exportAttemptedAt: null }, { exportAttemptedAt: { lt: this.leaseEnd() } }]
          },
          orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
          take: ComplianceConfig.DSR_EXPORT_BATCH,
          select: { id: true }
        })
      )
      .then(rows => rows.map(row => row.id))
  }

  // The count of the try is written and committed BEFORE the work: a request that kills the process every time stops being taken
  private claim(organizationId: string, requestId: string): Promise<boolean> {
    return this.jobContext.inOrganization(organizationId, () =>
      this.prisma.transaction(async tx => {
        const done = await tx.dataSubjectRequest.updateMany({
          where: {
            ...this.candidateWhere(organizationId),
            id: requestId,
            exportAttempts: { lt: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS },
            OR: [{ exportAttemptedAt: null }, { exportAttemptedAt: { lt: this.leaseEnd() } }]
          },
          data: { exportAttempts: { increment: 1 }, exportAttemptedAt: new Date() }
        })
        return done.count === 1
      })
    )
  }

  private async exportOne(
    organizationId: string,
    requestId: string,
    now: Date,
    report: DsrSellerExportReport
  ): Promise<void> {
    if (!(await this.claim(organizationId, requestId))) {
      report.skipped += 1
      return
    }
    try {
      const outcome = await this.jobContext.inOrganization(
        organizationId,
        () => this.build(organizationId, requestId, now),
        { timeout: ComplianceConfig.DSR_EXPORT_TRANSACTION_TIMEOUT_MS }
      )
      if (outcome === 'skipped') report.skipped += 1
      else report.exported += 1
    } catch (error) {
      // The organization went while the try ran: nothing is left to record, and the sweep leaves it as it does at the top
      if (error instanceof JobContextGoneError) {
        report.skipped += 1
        return
      }
      report.failed += 1
      const { code, final } = failureCodeOf(error)
      // The name only: the message of an error can hold a fragment of the data
      this.logger.error(
        { organizationId, requestId, code, errorName: errorName(error) },
        'the export of a seller request failed'
      )
      // The object may have been written before the transaction failed: when no row points at it, it goes now (a failure to delete is logged). When
      // a row DOES hold the key, the object is another worker's (it won the lock and exported): it is never deleted from here
      if (!(await this.holdsFile(organizationId, requestId))) {
        await this.deleteObject(organizationId, requestId)
      }
      if (await this.recordFailure(organizationId, requestId, code, final)) report.returned += 1
    }
  }

  private async build(
    organizationId: string,
    requestId: string,
    now: Date
  ): Promise<'exported' | 'skipped'> {
    return this.prisma.transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM data_subject_requests
        WHERE id = ${requestId} AND organization_id = ${organizationId} AND type = ${TYPE}
          AND status = ${DsrStatus.IN_PROGRESS} AND result_key IS NULL AND seller_document_hash IS NOT NULL
        FOR UPDATE SKIP LOCKED`
      if (locked.length === 0) return 'skipped'
      const row = await tx.dataSubjectRequest.findFirstOrThrow({
        where: { id: requestId, organizationId, type: TYPE },
        select: { sellerDocumentHash: true }
      })
      // The hash the request keeps while it is open is what finds the seller NOW (the ids it kept when it was opened may be old)
      if (row.sellerDocumentHash === null) return 'skipped'
      const content = await collectSellerExport(tx, organizationId, row.sellerDocumentHash, {
        indexKeyId: this.indexKey.id,
        head: key => this.storage.head(key),
        // The sealed seller and receiver are opened with the credentials key (the one being rotated included), here and nowhere else
        open: sealed => this.cipher.openRotating(sealed).credentials
      })
      const key = StorageKeys.dsrExport(requestId)
      // The object first, the row after: a death in between leaves an object the next try overwrites (same key) and a request still in progress.
      // The ZIP is encrypted with a password of this request alone; it is sealed here and never written anywhere else (not a log, not the audit
      // log): the reviewer receives it once, in the answer that gives them the link
      const password = newDsrExportPassword()
      const zip = streamDsrZip(
        content,
        {
          type: TYPE,
          generatedAt: now,
          notIncluded: DSR_SELLER_EXPORT_EXCLUDED,
          notice: DSR_SELLER_EXPORT_NOTICE
        },
        { stream: fileKey => this.storage.stream(fileKey) },
        password
      )
      await this.storage.putStream(key, zip.stream, ExportContentTypes.ZIP)
      const done = await tx.dataSubjectRequest.updateMany({
        where: {
          id: requestId,
          organizationId,
          type: TYPE,
          status: DsrStatus.IN_PROGRESS,
          resultKey: null
        },
        data: {
          // The request stays IN_PROGRESS: the closing is the decision of a second person, and it waits for this file
          resultKey: key,
          resultPasswordSealed: Buffer.from(
            sealDsrExportPassword(this.cipher, requestId, password)
          ),
          resultExpiresAt: new Date(now.getTime() + ComplianceConfig.DSR_EXPORT_LINK_DAYS * DAY_MS),
          exportFailureCode: null,
          // A file that ends well spends no try: a file that expires and is made again before anyone closes the request must not end with the
          // approvals wiped for a failure that never happened
          exportAttempts: 0
        }
      })
      if (done.count !== 1) throw new Error('the data request changed under its lock')
      this.audit.log({
        action: AuditAction.DSR_EXPORT_COMPLETED,
        actor: { system: true },
        organizationId,
        resourceType: DsrResourceTypes.REQUEST,
        resourceId: requestId,
        // Ids and counts: never the data, never the number, never the hash
        metadata: { type: TYPE, counts: content.counts, bytes: zip.written() }
      })
      return 'exported'
    })
  }

  // Back to the review queue with a code: the tries are spent (or the file is too large). The hash stays (the request is open); the approvals go,
  // so two people decide again what the data now is
  private async giveBack(
    tx: Parameters<Parameters<PrismaService['transaction']>[0]>[0],
    organizationId: string,
    requestId: string,
    reason: string
  ): Promise<void> {
    const done = await tx.dataSubjectRequest.updateMany({
      where: {
        id: requestId,
        organizationId,
        type: TYPE,
        status: DsrStatus.IN_PROGRESS,
        resultKey: null
      },
      data: {
        status: DsrStatus.MANUAL_REVIEW,
        approvals: [],
        exportAttempts: 0,
        exportAttemptedAt: null,
        exportFailureCode: reason
      }
    })
    if (done.count !== 1) return
    this.audit.log({
      action: AuditAction.DSR_EXPORT_FAILED,
      actor: { system: true },
      organizationId,
      resourceType: DsrResourceTypes.REQUEST,
      resourceId: requestId,
      metadata: { type: TYPE, reason }
    })
  }

  // A failed try is written in its own transaction (the one that failed rolled back). The request goes back to the review queue when it used its
  // last try (or at once when `final`); before that it waits for the next night.
  private async recordFailure(
    organizationId: string,
    requestId: string,
    code: string,
    final: boolean
  ): Promise<boolean> {
    try {
      return await this.jobContext.inOrganization(organizationId, () =>
        this.prisma.transaction(async tx => {
          await tx.dataSubjectRequest.updateMany({
            where: { id: requestId, organizationId, type: TYPE, status: DsrStatus.IN_PROGRESS },
            data: { exportFailureCode: code }
          })
          const row = await tx.dataSubjectRequest.findFirst({
            where: {
              id: requestId,
              organizationId,
              type: TYPE,
              status: DsrStatus.IN_PROGRESS,
              resultKey: null,
              ...(final
                ? {}
                : { exportAttempts: { gte: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS } })
            },
            select: { id: true }
          })
          if (row === null) return false
          await this.giveBack(tx, organizationId, requestId, code)
          return true
        })
      )
    } catch (error) {
      this.logger.error(
        { organizationId, requestId, errorName: errorName(error) },
        'the failure of a seller export could not be recorded'
      )
      return false
    }
  }

  // An export that used all its tries without ending (the last one killed the process, so no one recorded the failure) goes back to review
  private async returnExhausted(organizationId: string): Promise<number> {
    const given = await this.jobContext.inOrganization(organizationId, () =>
      this.prisma.transaction(async tx => {
        const rows = await tx.dataSubjectRequest.findMany({
          where: {
            ...this.candidateWhere(organizationId),
            exportAttempts: { gte: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS },
            OR: [{ exportAttemptedAt: null }, { exportAttemptedAt: { lt: this.leaseEnd() } }]
          },
          orderBy: { requestedAt: 'asc' },
          take: ComplianceConfig.DSR_EXPORT_BATCH,
          select: { id: true, exportFailureCode: true }
        })
        for (const row of rows) {
          await this.giveBack(
            tx,
            organizationId,
            row.id,
            row.exportFailureCode !== null && WAITING.includes(row.exportFailureCode)
              ? row.exportFailureCode
              : DsrFailureCodes.EXPORT_FAILED
          )
        }
        return rows
      })
    )
    // A try that died between the put and the commit may have left its ZIP, and no row points at it: it goes with the return to review
    for (const row of given) await this.deleteObject(organizationId, row.id)
    return given.length
  }

  // Whether the request has a file recorded. A read that fails answers "yes": a file that stays one more night (the purge and the return of an
  // exhausted request delete it) is better than the object of a request that did export, deleted from under it
  private async holdsFile(organizationId: string, requestId: string): Promise<boolean> {
    try {
      const row = await this.jobContext.inOrganization(organizationId, () =>
        this.prisma.transaction(tx =>
          tx.dataSubjectRequest.findFirst({
            where: { id: requestId, organizationId, type: TYPE },
            select: { resultKey: true }
          })
        )
      )
      return row?.resultKey != null
    } catch {
      return true
    }
  }

  // Deleting a key that is not there is not an error; one that cannot be deleted is logged and the next run looks again. The key is built from the
  // id of the request, so it is the same for every try: callers delete it only when no row holds it (`holdsFile`) or the request is being returned
  private async deleteObject(organizationId: string, requestId: string): Promise<void> {
    await this.storage.delete(StorageKeys.dsrExport(requestId)).catch((error: unknown) => {
      this.logger.error(
        { organizationId, requestId, errorName: errorName(error) },
        'the file of a seller data export could not be deleted'
      )
    })
  }

  // The file of an export whose link date passed is deleted and the key cleared, whatever the state of the request (a closed one keeps the date too).
  // The object goes first (deleting a missing key is not an error); the key is cleared only if it is still the same one.
  private async purgeExpired(organizationId: string, now: Date): Promise<number> {
    const due = await this.jobContext.inOrganization(organizationId, () =>
      this.prisma.transaction(tx =>
        tx.dataSubjectRequest.findMany({
          where: {
            organizationId,
            type: TYPE,
            resultKey: { not: null },
            // A request that was rejected or cancelled after its file was made keeps nothing: the file goes with the decision, not with its date
            OR: [
              { resultExpiresAt: { lte: now } },
              { status: { in: [DsrStatus.REJECTED, DsrStatus.CANCELLED] } }
            ]
          },
          orderBy: [{ resultExpiresAt: 'asc' }, { id: 'asc' }],
          take: ComplianceConfig.DSR_EXPORT_BATCH,
          select: { id: true, resultKey: true }
        })
      )
    )
    let purged = 0
    for (const row of due) {
      if (row.resultKey === null) continue
      try {
        await this.storage.delete(row.resultKey)
        const done = await this.jobContext.inOrganization(organizationId, () =>
          this.prisma.transaction(async tx => {
            const cleared = await tx.dataSubjectRequest.updateMany({
              where: { id: row.id, organizationId, type: TYPE, resultKey: row.resultKey },
              data: { resultKey: null, resultPasswordSealed: null }
            })
            if (cleared.count === 1) {
              this.audit.log({
                action: AuditAction.DSR_EXPORT_PURGED,
                actor: { system: true },
                organizationId,
                resourceType: DsrResourceTypes.REQUEST,
                resourceId: row.id,
                metadata: { type: TYPE }
              })
            }
            return cleared.count === 1
          })
        )
        if (done) purged += 1
      } catch (error) {
        this.logger.error(
          { organizationId, requestId: row.id, errorName: errorName(error) },
          'the file of an expired seller export could not be deleted; the next run tries again'
        )
      }
    }
    return purged
  }
}
