// rls-context: every database access of this file runs inside `unit` (JobContext.inOrganization)
import { Injectable } from '@nestjs/common'
import type { Gauge } from '@prometheus-io/client'
import { PinoLogger } from 'nestjs-pino'

import { JobContext, PrismaService } from '@platform/core/database'
import {
  AccountRole,
  BooksFindingKind,
  CashKind,
  CodStatus,
  FinanceSweepLimits,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  PartyType,
  ReconciliationMatchStatus,
  RemittanceStatus,
  SaleRecognition,
  SurplusHoldStatus
} from '@platform/core/domain'
import {
  type CarrierReceivableDifference,
  carrierReceivableDifferences
} from '@platform/core/finance'
import { MetricNames } from '@platform/core/metrics'
import { InjectMetric } from '@platform/core/metrics-module'

export interface BooksReconcileReport {
  carrierReceivable: { connectionId: string; differenceCents: number }[]
  // The paid orders with no entry are counted by their own check (`PaidOrdersReconciler`), not here
  counts: Record<
    Exclude<
      BooksFindingKind,
      BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE | BooksFindingKind.PAID_ORDER_WITHOUT_ENTRY
    >,
    number
  >
}

// The label of the log of the count of pending surpluses (a gauge of its own, not a series of the findings gauge)
const SURPLUS_CHECK = 'surplus_holds_pending'
const NOT_COMPARABLE = Symbol('not comparable')

interface CarrierRow {
  connection_id: string
  cents: bigint
}

interface CountRow {
  n: bigint
}

// The read-only checks of the books of one organization (4B.8b-2c, TDD_18 §5.1 and §6.1): the receivable of each carrier against its open
// cash-on-delivery guides, the lines of a statement nobody matched, the fiscal documents a close would leave queued or rejected, and the
// credit notes of a whole order that has no return. It NEVER writes to the books and never queues a posting: it counts, sets a gauge and logs,
// and a person decides. A count it cannot read is logged and the rest goes on; the job fails at the end so the queue asks again.
@Injectable()
export class BooksReconciler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    @InjectMetric(MetricNames.FINANCE_BOOKS_FINDINGS) private readonly findings: Gauge<string>,
    @InjectMetric(MetricNames.FINANCE_SURPLUS_HOLDS_PENDING)
    private readonly surplusPending: Gauge<string>,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(BooksReconciler.name)
  }

  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganization(organizationId, work, {
      maxWait: FinanceSweepLimits.CONTEXT_MAX_WAIT_MS,
      timeout: FinanceSweepLimits.CONTEXT_TIMEOUT_MS
    })
  }

  async reconcile(organizationId: string): Promise<BooksReconcileReport> {
    const failures: Error[] = []
    const attempt = async <T>(
      // The name of the check in the log: a kind of the findings gauge, or the label of a check that has a gauge of its own
      kind: BooksFindingKind | typeof SURPLUS_CHECK,
      read: () => Promise<T>
    ): Promise<T | null> => {
      try {
        return await this.unit(organizationId, read)
      } catch (error) {
        // The other checks go on; the gauge of this one keeps its last value, and the job fails at the end
        failures.push(error instanceof Error ? error : new Error(String(error)))
        this.logger.error({ organizationId, kind }, 'a check of the books could not be read')
        return null
      }
    }
    const set = (kind: BooksFindingKind, value: number): void => {
      this.findings.set({ organization_id: organizationId, kind }, value)
    }

    const differences = await attempt(BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE, () =>
      this.carrierReceivableIfComparable(organizationId)
    )
    const carrierReceivable = (
      differences === null || differences === NOT_COMPARABLE ? [] : differences
    ).map(row => ({
      connectionId: row.connectionId,
      differenceCents: Number(row.differenceCents)
    }))
    if (differences === NOT_COMPARABLE) {
      // The series of an organization that is not compared must not keep the number it had when it was: it goes away, so an alert on it ends
      this.findings.remove({
        organization_id: organizationId,
        kind: BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE
      })
    }
    if (differences !== null && differences !== NOT_COMPARABLE) {
      set(BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE, differences.length)
      for (const row of differences) {
        this.logger.warn(
          {
            organizationId,
            connectionId: row.connectionId,
            ledgerCents: row.ledgerCents.toString(),
            openCents: row.openCents.toString(),
            differenceCents: row.differenceCents.toString()
          },
          'the receivable of a carrier in the books is not what its open guides add up to'
        )
      }
    }

    const counts = {
      [BooksFindingKind.CASH_UNRECONCILED_LINES]: 0,
      [BooksFindingKind.FISCAL_DOCUMENTS_QUEUED]: 0,
      [BooksFindingKind.FISCAL_DOCUMENTS_REJECTED]: 0,
      [BooksFindingKind.CREDIT_NOTE_WITHOUT_RETURN]: 0
    }
    const reads: [keyof typeof counts, () => Promise<number>][] = [
      [
        BooksFindingKind.CASH_UNRECONCILED_LINES,
        () => this.unmatchedStatementLines(organizationId)
      ],
      [
        BooksFindingKind.FISCAL_DOCUMENTS_QUEUED,
        () => this.fiscalDocuments(organizationId, FiscalDocumentStatus.QUEUED)
      ],
      [
        BooksFindingKind.FISCAL_DOCUMENTS_REJECTED,
        () => this.fiscalDocuments(organizationId, FiscalDocumentStatus.REJECTED)
      ],
      [
        BooksFindingKind.CREDIT_NOTE_WITHOUT_RETURN,
        () => this.creditNotesWithoutReturn(organizationId)
      ]
    ]
    for (const [kind, read] of reads) {
      const value = await attempt(kind, read)
      if (value !== null) {
        counts[kind] = value
        set(kind, value)
      }
    }
    // The surpluses nobody decided: they are NOT in the books until a person approves them (E5b). A gauge of its own, so its alert (more than zero for
    // three days) does not depend on the kinds above
    const pending = await attempt(SURPLUS_CHECK, () => this.pendingSurplusHolds(organizationId))
    if (pending !== null) this.surplusPending.set({ organization_id: organizationId }, pending)
    this.logger.info(
      { organizationId, counts, carriers: carrierReceivable.length },
      'the books were read'
    )

    const [only] = failures
    if (only !== undefined && failures.length === 1) throw only
    if (failures.length > 1) {
      throw new AggregateError(failures, 'several read-only checks of the books failed')
    }
    return { carrierReceivable, counts }
  }

  // The books recognize the sale of a cash-on-delivery order when it is SHIPPED or when it is DELIVERED (`recognizeSaleOn`, default delivered).
  // The guides that say what is open are the delivered ones (`pending_remittance`, `discrepancy`), so when the sale is recognized at shipping
  // every guide in transit has its receivable and no open guide to match: the comparison would be a permanent difference. It is not made
  // for such an organization, and the gauge of the kind is left alone (it says nothing instead of a number that means nothing).
  private async carrierReceivableIfComparable(
    organizationId: string
  ): Promise<CarrierReceivableDifference[] | typeof NOT_COMPARABLE> {
    const settings = await this.prisma.client.financeSettings.findUnique({
      where: { organizationId },
      select: { recognizeSaleOn: true }
    })
    // No books set up: there is no receivable to compare, and the answer is no difference (the one path that sets the gauge, to zero, without
    // having compared anything)
    if (settings === null) return []
    if (settings.recognizeSaleOn === String(SaleRecognition.SHIPPED)) {
      this.logger.debug(
        { organizationId },
        'the receivable of the carriers is not compared: the sale is recognized when it ships'
      )
      return NOT_COMPARABLE
    }
    return this.carrierReceivable(organizationId)
  }

  // What the books say each carrier owes (debits less credits of the receivable account, by the carrier named on the line) against what its open
  // guides say: a delivered guide the carrier has not remitted (or remitted short) is what it had to collect (`cod_amount_cents`, the gross the entries of E3, E5 and E7 work on; `cod_expected_cents` is net of the fee and would not match what a remittance that deducted it cleared) less what the CONFIRMED remittances cleared of it (a voided one gave the receivable back, as the posting of a later remittance reads it). A
  // guide whose sale entry is still in the queue makes a difference that a later check no longer sees; one that stays is for a person.
  // [ACCOUNTANT] (4B.8b-2c): the rule for what each kind of difference means (a return settled against the carrier, a legacy line with no
  // settlement row) is the accountant's; this check only names the carriers.
  private async carrierReceivable(organizationId: string): Promise<CarrierReceivableDifference[]> {
    const ledger = await this.prisma.client.$queryRaw<CarrierRow[]>`
      SELECT ln.party_id AS connection_id, SUM(ln.debit_cents - ln.credit_cents)::bigint AS cents
      FROM journal_lines ln
      JOIN account_role_mappings m
        ON m.organization_id = ln.organization_id AND m.account_id = ln.account_id AND m.role = ${AccountRole.RECEIVABLE_CARRIERS}
      WHERE ln.organization_id = ${organizationId}
        AND ln.party_type = ${PartyType.CARRIER_CONNECTION}
        AND ln.party_id IS NOT NULL
      GROUP BY ln.party_id`
    const open = await this.prisma.client.$queryRaw<CarrierRow[]>`
      SELECT sh.connection_id AS connection_id,
        (SUM(sh.cod_amount_cents) - COALESCE(SUM(cl.cleared), 0))::bigint AS cents
      FROM shipments sh
      JOIN stores st ON st.id = sh.store_id
      LEFT JOIN (
        SELECT cs.shipment_id, SUM(cs.cleared_cents) AS cleared
        FROM cod_remittance_line_settlements cs
        -- the table has no composite key to its remittance (remittance_id, store_id): a row of another store than its remittance is reachable, and
        -- it is not read
        JOIN cod_remittances rm ON rm.id = cs.remittance_id AND rm.store_id = cs.store_id
        WHERE cs.organization_id = ${organizationId}
          AND rm.status = ${RemittanceStatus.CONFIRMED}
        GROUP BY cs.shipment_id
      ) cl ON cl.shipment_id = sh.id
      WHERE st.organization_id = ${organizationId}
        AND sh.cod_amount_cents IS NOT NULL
        AND sh.cod_status IN (${CodStatus.PENDING_REMITTANCE}, ${CodStatus.DISCREPANCY})
      GROUP BY sh.connection_id`
    return carrierReceivableDifferences(
      ledger.map(row => ({ connectionId: row.connection_id, cents: row.cents })),
      open.map(row => ({ connectionId: row.connection_id, cents: row.cents }))
    )
  }

  // The lines of the statements of the cash accounts (cash, bank, wallet) that no person confirmed against the journal
  private async pendingSurplusHolds(organizationId: string): Promise<number> {
    return this.prisma.client.codSurplusHold.count({
      where: { organizationId, status: SurplusHoldStatus.PENDING }
    })
  }

  private async unmatchedStatementLines(organizationId: string): Promise<number> {
    const rows = await this.prisma.client.$queryRaw<CountRow[]>`
      SELECT COUNT(*)::bigint AS n
      FROM bank_statement_lines l
      JOIN ledger_accounts a ON a.organization_id = l.organization_id AND a.id = l.account_id
      WHERE l.organization_id = ${organizationId}
        AND a.cash_kind IN (${CashKind.CASH}, ${CashKind.BANK}, ${CashKind.WALLET})
        AND NOT EXISTS (
          SELECT 1 FROM reconciliation_matches r
          WHERE r.organization_id = l.organization_id
            AND r.statement_line_id = l.id
            AND r.status = ${ReconciliationMatchStatus.CONFIRMED}
        )`
    return Number(rows[0]?.n ?? 0n)
  }

  private async fiscalDocuments(
    organizationId: string,
    status: FiscalDocumentStatus
  ): Promise<number> {
    return this.prisma.client.fiscalDocument.count({ where: { organizationId, status } })
  }

  // A credit note of a whole order (no return row of its own) for an order that has no return row at all: a return that the books and the
  // returns screen do not know. A voided note is not one.
  private async creditNotesWithoutReturn(organizationId: string): Promise<number> {
    const rows = await this.prisma.client.$queryRaw<CountRow[]>`
      SELECT COUNT(*)::bigint AS n
      FROM fiscal_documents d
      WHERE d.organization_id = ${organizationId}
        AND d.kind = ${FiscalDocumentKind.CREDIT_NOTE}
        AND d.return_id IS NULL
        AND d.order_id IS NOT NULL
        AND d.status <> ${FiscalDocumentStatus.VOIDED}
        AND NOT EXISTS (
          SELECT 1 FROM order_returns r WHERE r.store_id = d.store_id AND r.order_id = d.order_id
        )`
    return Number(rows[0]?.n ?? 0n)
  }
}
