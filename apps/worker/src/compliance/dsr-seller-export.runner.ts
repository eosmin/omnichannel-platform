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
import { CredentialCipher, REFUSE_FORMAT_1 } from '@platform/core/crypto'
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
      report.purged += await this.purgeOrphans(organizationId)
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

  // The count of the try is written and committed BEFORE the work: a request that kills the process every time stops being taken. Answers the
  // number of THIS try (read in the same transaction, under the lock of the UPDATE), which names the object of the try; null when it was not taken
  private claim(organizationId: string, requestId: string): Promise<number | null> {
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
        if (done.count !== 1) return null
        const row = await tx.dataSubjectRequest.findFirstOrThrow({
          where: { id: requestId, organizationId, type: TYPE },
          select: { exportAttempts: true }
        })
        return row.exportAttempts
      })
    )
  }

  private async exportOne(
    organizationId: string,
    requestId: string,
    now: Date,
    report: DsrSellerExportReport
  ): Promise<void> {
    const attempt = await this.claim(organizationId, requestId)
    if (attempt === null) {
      report.skipped += 1
      return
    }
    const key = StorageKeys.dsrSellerExport(requestId, attempt)
    try {
      const outcome = await this.jobContext.inOrganization(
        organizationId,
        () => this.build(organizationId, requestId, key, now),
        { timeout: ComplianceConfig.DSR_EXPORT_TRANSACTION_TIMEOUT_MS }
      )
      if (outcome === 'skipped') {
        report.skipped += 1
      } else {
        report.exported += 1
        // A try that died after its put left an object no row names: the try that ended well takes it out (best effort, logged when it cannot)
        await this.deleteEveryTry(organizationId, requestId, attempt)
      }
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
      // The object of THIS try may have been written before the transaction failed: no row points at it, so it goes now (a failure to delete is
      // logged). The key names the try, so the object of a later try (another worker that took the request after the lease) is never this one
      await this.deleteObject(organizationId, requestId, key)
      if (await this.recordFailure(organizationId, requestId, code, final)) report.returned += 1
    }
  }

  private async build(
    organizationId: string,
    requestId: string,
    key: string,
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
        open: (sealed, aad) => this.cipher.openRotating(sealed, aad, REFUSE_FORMAT_1).credentials
      })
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
    for (const row of given) await this.deleteEveryTry(organizationId, row.id)
    return given.length
  }

  // A request rejected or cancelled that NEVER ended an export has no `resultKey`, but a try that died after its put left an object (sealed with a
  // password nobody kept, still the seller's data). Its tries are counted, so `exportAttempts > 0` finds it; once the objects are gone the count is
  // cleared, so the next night does not look again.
  private async purgeOrphans(organizationId: string): Promise<number> {
    const rows = await this.jobContext.inOrganization(organizationId, () =>
      this.prisma.transaction(tx =>
        tx.dataSubjectRequest.findMany({
          where: {
            organizationId,
            type: TYPE,
            status: { in: [DsrStatus.REJECTED, DsrStatus.CANCELLED] },
            resultKey: null,
            exportAttempts: { gt: 0 }
          },
          orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
          take: ComplianceConfig.DSR_EXPORT_BATCH,
          select: { id: true }
        })
      )
    )
    let purged = 0
    for (const row of rows) {
      // How many objects of its tries the bucket holds now (a request that tried and left nothing is only looked at)
      const present = await this.objectsOfTries(row.id)
      // Forget the request ONLY when every object is gone: a delete that failed (the bucket down, a refused key) leaves the count, so the next
      // night looks again, and nothing is audited as purged
      if (!(await this.deleteEveryTry(organizationId, row.id))) continue
      const cleared = await this.jobContext.inOrganization(organizationId, () =>
        this.prisma.transaction(async tx => {
          const done = await tx.dataSubjectRequest.updateMany({
            where: {
              id: row.id,
              organizationId,
              type: TYPE,
              status: { in: [DsrStatus.REJECTED, DsrStatus.CANCELLED] },
              resultKey: null
            },
            data: { exportAttempts: 0 }
          })
          if (done.count === 1) {
            this.audit.log({
              action: AuditAction.DSR_EXPORT_PURGED,
              actor: { system: true },
              organizationId,
              resourceType: DsrResourceTypes.REQUEST,
              resourceId: row.id,
              // `checked`: the request was looked at; `objects` is how many objects were found and deleted (never a key, never data)
              metadata: { type: TYPE, orphan: 'checked', objects: present }
            })
          }
          return done.count === 1
        })
      )
      if (cleared && present > 0) purged += 1
    }
    return purged
  }

  // How many objects of the tries of a request the bucket holds (a head that fails counts as none: the delete that follows decides)
  private async objectsOfTries(requestId: string): Promise<number> {
    let found = 0
    for (let attempt = 1; attempt <= ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS; attempt += 1) {
      const head = await this.storage
        .head(StorageKeys.dsrSellerExport(requestId, attempt))
        .catch(() => null)
      if (head !== null) found += 1
    }
    return found
  }

  // Deletes the object of every try a request can have made (1..MAX), except one. A key that is not there is not an error, and it costs MAX-1
  // deletes of keys that are not there (a request, not a hot path).
  // Contract: the `.catch` of `deleteObject` stays, so this never throws; a delete that threw would mark FAILED an export that already ended well
  // (the success path calls this after the commit). The answer says whether every delete went through: the ones of tries that died with no catch (a process killed after the put) are no row's
  // `resultKey`, and they hold the seller's data (sealed with a password nobody kept, but data still). A key that is not there is not an error.
  private async deleteEveryTry(
    organizationId: string,
    requestId: string,
    except?: number
  ): Promise<boolean> {
    let all = true
    for (let attempt = 1; attempt <= ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS; attempt += 1) {
      if (attempt === except) continue
      const gone = await this.deleteObject(
        organizationId,
        requestId,
        StorageKeys.dsrSellerExport(requestId, attempt)
      )
      all = all && gone
    }
    // Whether EVERY delete went through: a caller that is about to forget the request (clear a count, a key) must not do it while an object stays
    return all
  }

  // Deleting a key that is not there is not an error; one that cannot be deleted is logged and the next run looks again
  private async deleteObject(
    organizationId: string,
    requestId: string,
    key: string
  ): Promise<boolean> {
    return this.storage.delete(key).then(
      () => true,
      (error: unknown) => {
        this.logger.error(
          { organizationId, requestId, errorName: errorName(error) },
          'the file of a seller data export could not be deleted'
        )
        return false
      }
    )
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
        // And the objects of the other tries: a try that died after its put, followed by one that ended well, left an object no row names
        // A delete of another try that fails keeps the key: the next run looks again (the catch below logs it, by the kind of error only)
        if (!(await this.deleteEveryTry(organizationId, row.id))) {
          throw new Error('the object of another try could not be deleted')
        }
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
