// rls-context: every database access of this run happens inside `unit` (JobContext.inOrganization), one short unit per page and per hash
import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { DsrResourceTypes } from '@platform/core/compliance'
import { JobContext, PrismaService } from '@platform/core/database'
import { SellerRetentionErase } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'

// What one run of one organization did. Counts only: never a hash, never a document.
export interface SellerRetentionReport {
  // Hashes the database said may be due, and decided one by one
  considered: number
  // Hashes erased, and the purchase rows they held
  erasedSellers: number
  erasedRows: number
  // Hashes something still holds (an open request, a document that is not final, a mark): they are decided again tomorrow
  held: number
  // The function could not take a lock in 5 s (answer -1): the run of the organization stops there, the rest waits for tomorrow
  lockGaveUp: number
  failed: number
  truncated: boolean
}

// The erasure of the seller of the purchases from an excluded subject when the retention of ALL their records ended (DSR-seller PR 3). The decision is
// the database's: `fiscal_seller_erase_due_hashes` is a cheap list, and `fiscal_erase_seller_after_retention` rechecks everything under a lock and
// computes the date from its own clock (no date is ever passed from here). The purchase stays; the sealed seller and its hash go together. Idempotent:
// an erased row no longer matches the list. One hash at a time in its own unit, so one failing hash does not hold the others.
@Injectable()
export class SellerRetentionEraser {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly audit: AuditService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(SellerRetentionEraser.name)
  }

  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganization(organizationId, work, {
      maxWait: SellerRetentionErase.CONTEXT_MAX_WAIT_MS,
      timeout: SellerRetentionErase.CONTEXT_TIMEOUT_MS
    })
  }

  async run(
    organizationId: string,
    options: { pageSize?: number; maxHashes?: number } = {}
  ): Promise<SellerRetentionReport> {
    const pageSize = options.pageSize ?? SellerRetentionErase.PAGE_SIZE
    const maxHashes = options.maxHashes ?? SellerRetentionErase.MAX_HASHES_PER_RUN
    const report: SellerRetentionReport = {
      considered: 0,
      erasedSellers: 0,
      erasedRows: 0,
      held: 0,
      lockGaveUp: 0,
      failed: 0,
      truncated: false
    }
    return this.erasePages(organizationId, pageSize, maxHashes, report)
  }

  private async erasePages(
    organizationId: string,
    pageSize: number,
    maxHashes: number,
    report: SellerRetentionReport
  ): Promise<SellerRetentionReport> {
    let after: string | null = null
    let recordFailuresInARow = 0
    for (;;) {
      const cursor: string | null = after
      const page: { hash: string }[] = await this.unit(
        organizationId,
        () =>
          this.prisma.client.$queryRaw<{ hash: string }[]>`
          SELECT fiscal_seller_erase_due_hashes(${organizationId}, ${cursor}, ${pageSize}) AS hash`
      )
      for (const { hash } of page) {
        if (report.considered >= maxHashes) {
          report.truncated = true
          return report
        }
        report.considered += 1
        let recordRefused = false
        try {
          const erased = await this.unit(organizationId, async () => {
            const answer = await this.prisma.client.$queryRaw<{ n: number }[]>`
              SELECT fiscal_erase_seller_after_retention(${organizationId}, ${hash}) AS n`
            const rows = answer[0]?.n ?? 0
            if (rows > 0) {
              await this.record(organizationId, rows).catch((error: unknown) => {
                recordRefused = true
                throw error
              })
            }
            return rows
          })
          if (erased < 0) {
            // The lock of the organization (or a row) is held by somebody else and every other hash of this run would wait the same 5 s behind it: a slot
            // of the heavy queue is not kept for hours by one organization. What was not looked at is decided again tomorrow.
            report.lockGaveUp += 1
            report.held += 1
            report.truncated = true
            this.logger.warn(
              { organizationId },
              'the erasure of the sellers could not take its lock in time, the run stops until tomorrow'
            )
            return report
          }
          if (erased > 0) {
            report.erasedSellers += 1
            report.erasedRows += erased
          } else {
            report.held += 1
          }
        } catch (error) {
          // The name of the error, never the hash: the next night decides it again
          report.failed += 1
          this.logger.error(
            { organizationId, errorName: errorName(error) },
            'the erasure of a seller after its retention failed'
          )
        }
        // Records that fail one after another are not about the sellers: every other one would be erased, rolled back and waited for
        // in turn, holding the locks of the organization each time. The run stops, as at a -1. One alone does not stop it: a seller
        // whose erasure takes the whole unit also fails at its record. Any other outcome starts the count again. The next night asks
        // in the same order, so sellers that fail their record every night, together, would keep the later ones waiting (plan, 7.3)
        recordFailuresInARow = recordRefused ? recordFailuresInARow + 1 : 0
        if (recordFailuresInARow >= SellerRetentionErase.MAX_RECORD_FAILURES_IN_A_ROW) {
          report.truncated = true
          return report
        }
      }
      if (page.length < pageSize) break
      after = page.at(-1)?.hash ?? null
    }
    return report
  }

  // One entry per seller, written in the unit that erases it: both commit or neither does, so a process killed between two sellers
  // leaves no erasure without its record, and an erased row is never listed (nor recorded) again. Counts only
  private record(organizationId: string, purchases: number): Promise<void> {
    return this.audit.logInTransaction({
      action: AuditAction.DSR_SELLER_ERASED,
      actor: { system: true },
      organizationId,
      resourceType: DsrResourceTypes.SELLER_RETENTION,
      resourceId: organizationId,
      metadata: { sellers: 1, purchases }
    })
  }
}
