// rls-context: every database access of this run happens inside `unit` (JobContext.inOrganization), one short unit per page and per value
import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { JobContext, PrismaService } from '@platform/core/database'
import { FISCAL_RESEAL_WRITE_FAILED, FiscalLimits } from '@platform/core/domain'
import { type FiscalResealReport, FiscalResealService } from '@platform/fiscal/runtime'

// The nightly step of a rotation of CREDENTIALS_ENCRYPTION_KEY (Step 7.3-S11b): while the deployment holds a previous key, the fiscal
// values of the organization that open only with it are sealed again with the current one. Without a previous key it does nothing and reads
// nothing. A value that cannot be handled is counted and logged by its failure code; the job fails when any was, so the queue (and the
// alarm of a failed job) tells the operator that the previous key cannot be retired yet.
@Injectable()
export class FiscalResealer {
  constructor(
    private readonly reseal: FiscalResealService,
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(FiscalResealer.name)
  }

  // For the nightly jobs of the sealed values, which visit EVERY organization: one with no books is never visited by the check of the books,
  // which calls `reconcile`, and yet can hold issuer credentials and customer tax data. One with books is left to that check, so that its
  // fiscal values are swept once a night.
  async reconcileWithoutBooks(organizationId: string): Promise<void> {
    if (await this.hasBooks(organizationId)) return
    await this.reconcile(organizationId)
  }

  // The same from the sweep of the binding, whose job does not ask again for a value that does not open: an error line (the service writes one
  // per value too), and tomorrow's run tries the rest. A failure of a read or of the context rejects the job. A write the database
  // refused is caught per value by the service: with others written it is only in that line, and with none written the job rejects, to be asked
  // again (a value alone that cannot be written rejects it every night, with nothing left behind it).
  async bindWithoutBooks(organizationId: string): Promise<void> {
    if (await this.hasBooks(organizationId)) return
    const report = await this.run(organizationId)
    if (countOf(report.failed) > 0 || report.truncated) {
      this.logger.error(
        { organizationId, failed: report.failed, truncated: report.truncated },
        'fiscal values are still not bound to their rows (see the counts by code)'
      )
    }
    const refused = report.failed[FISCAL_RESEAL_WRITE_FAILED] ?? 0
    if (refused > 0 && report.resealed === 0) {
      throw new Error(`${refused} fiscal values could not be written (see the log by code)`)
    }
  }

  async reconcile(organizationId: string): Promise<void> {
    const failed = countOf((await this.run(organizationId)).failed)
    // A mask that cannot be calculated is in the log and the report, never a failed job: it would fail every night and nothing retries can fix
    if (failed > 0) {
      throw new Error(
        `${failed} fiscal values were not sealed again or masked (see the log by code)`
      )
    }
  }

  private async hasBooks(organizationId: string): Promise<boolean> {
    const settings = await this.jobContext.inOrganization(organizationId, () =>
      this.prisma.client.financeSettings.findUnique({
        where: { organizationId },
        select: { organizationId: true }
      })
    )
    return settings !== null
  }

  private async run(organizationId: string): Promise<FiscalResealReport> {
    const report = await this.reseal.run(organizationId, work =>
      this.jobContext.inOrganization(organizationId, work, {
        maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
        timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
      })
    )
    const failed = countOf(report.failed)
    const maskFailed = countOf(report.maskFailed)
    if (maskFailed > 0 || report.truncated) {
      this.logger.warn(
        { organizationId, maskFailed: report.maskFailed, truncated: report.truncated },
        'some masked receivers were not calculated, or the run stopped at its cap'
      )
    }
    if (report.enabled || report.masked > 0 || failed > 0 || maskFailed > 0) {
      this.logger.info(
        { organizationId, ...report },
        'the fiscal values were checked for the previous key and the masks'
      )
    }
    return report
  }
}

const countOf = (byCode: Record<string, number>): number =>
  Object.values(byCode).reduce((sum, n) => sum + n, 0)
