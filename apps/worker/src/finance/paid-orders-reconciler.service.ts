// rls-context: every database access of this file runs inside `unit` (JobContext.inOrganization)
import { Injectable } from '@nestjs/common'
import type { Gauge } from '@prometheus-io/client'
import { PinoLogger } from 'nestjs-pino'

import { JobContext, PrismaService } from '@platform/core/database'
import {
  BooksFindingKind,
  FinancePostingKey,
  FinanceSweepLimits,
  OrderStatus,
  PaymentMethod,
  PaymentStatus
} from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import { MetricNames } from '@platform/core/metrics'
import { InjectMetric } from '@platform/core/metrics-module'

// The text before and after the id in a key built from an order id. The key must wrap the id exactly once: any other shape would turn the
// concatenation in the query into NULL and the check into noise, so it is refused here instead
export function keyAround(build: (id: string) => string): [string, string] {
  const parts = build('\u0000').split('\u0000')
  if (parts.length !== 2)
    throw new Error('the key of the advance of an order does not wrap its id once')
  return [parts[0] ?? '', parts[1] ?? '']
}

export interface PaidOrdersReport {
  // The orders the check looked at: paid in full, not cash on delivery, not cancelled, with no `paid_at`
  examined: number
  // Of those, the ones with no entry of the advance (E1) in the journal
  withoutEntry: number
}

interface CountRow {
  examined: bigint
  without_entry: bigint
}

// A read-only check of the advance of the orders paid before `paid_at` existed, or by a worker of an older build in a rolling deploy
// (4B.8b-2c PR3): the sweep of E1 reads `paid_at` and never an order without it (dating it by `updated_at` could post the advance twice), so
// such an order whose entry was never made would stay out of the books for good. This check only COUNTS them, sets the gauge and logs; it
// never posts, never fills `paid_at` and never touches the journal: a person decides, with the accountant (the advance of an order paid
// before the books began may be in the opening balance, which is why the sweep does not guess).
@Injectable()
export class PaidOrdersReconciler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    @InjectMetric(MetricNames.FINANCE_BOOKS_FINDINGS) private readonly findings: Gauge<string>,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(PaidOrdersReconciler.name)
  }

  async reconcile(organizationId: string): Promise<PaidOrdersReport> {
    let report: PaidOrdersReport
    try {
      report = await this.jobContext.inOrganization(
        organizationId,
        () => this.count(organizationId),
        {
          maxWait: FinanceSweepLimits.CONTEXT_MAX_WAIT_MS,
          timeout: FinanceSweepLimits.CONTEXT_TIMEOUT_MS
        }
      )
    } catch (error) {
      // The gauge keeps its last value and the job fails so the queue asks again: the log says which check it was
      this.logger.error(
        {
          organizationId,
          kind: BooksFindingKind.PAID_ORDER_WITHOUT_ENTRY,
          errorName: errorName(error)
        },
        'the check of the paid orders could not be read'
      )
      throw error
    }
    this.findings.set(
      { organization_id: organizationId, kind: BooksFindingKind.PAID_ORDER_WITHOUT_ENTRY },
      report.withoutEntry
    )
    if (report.withoutEntry > 0) {
      this.logger.warn(
        { organizationId, ...report },
        'orders with a completed payment have no date of payment and no entry with the key of the system for the advance'
      )
    }
    return report
  }

  // The key of the entry is the one the posting writes (`FinancePostingKey.ORDER_PAYMENT`): built in SQL from the same pattern, so a change
  // of the key breaks the spec instead of silently counting every order
  private async count(organizationId: string): Promise<PaidOrdersReport> {
    const [before, after] = keyAround(FinancePostingKey.ORDER_PAYMENT)
    const rows = await this.prisma.client.$queryRaw<CountRow[]>`
      SELECT COUNT(*)::bigint AS examined,
        COUNT(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM journal_entries je
          WHERE je.organization_id = ${organizationId}
            AND je.idempotency_key = ${before}::text || o.id || ${after}::text
        ))::bigint AS without_entry
      FROM orders o
      JOIN stores st ON st.id = o.store_id
      WHERE st.organization_id = ${organizationId}
        AND o.payment_status = ${PaymentStatus.COMPLETED}
        AND o.payment_method <> ${PaymentMethod.CASH_ON_DELIVERY}
        AND o.status <> ${OrderStatus.CANCELLED}
        AND o.paid_at IS NULL`
    return {
      examined: Number(rows[0]?.examined ?? 0n),
      withoutEntry: Number(rows[0]?.without_entry ?? 0n)
    }
  }
}
