import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { JobContext, type PrismaTransaction, PrismaService } from '@platform/core/database'
import {
  AccountRole,
  CodStatus,
  EntryOrigin,
  FinanceAutoMemo,
  FinanceEventKind,
  FinanceEventSource,
  FinanceLockScopes,
  FinancePostingFailureReason,
  FinancePostingKey,
  FinancePostingOutcome,
  FinanceSourceType,
  GuideMovementKind,
  hasReceivedUnits,
  InventoryMovementType,
  InventoryReferenceType,
  JournalEntryType,
  PartyType,
  OrderReturnStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  RemittanceDestinationProblem,
  remittanceDestinationProblem,
  ReturnCostAgainst,
  ReturnSettlementKind,
  RemittanceStatus,
  SaleRecognition,
  SettlingOutcomes,
  SurplusDecisionReason,
  SurplusHoldStatus,
  TRANSFER_WRITE_OFF_POSTING_START,
  ShipmentInactiveStatuses,
  ShipmentKind,
  ShipmentStatus,
  ShippingPayer,
  TransferShortageAction,
  TransferStatus
} from '@platform/core/domain'
import { errorName, PlatformException } from '@platform/core/errors'
import { DomainEvents } from '@platform/core/event-bus'
import { Events } from '@platform/core/events'

import {
  adjustmentLines,
  transferWriteOffLines,
  type AutoEntry,
  issueCost,
  orderPaymentLines,
  type RoleAccounts,
  saleAmounts,
  saleLines,
  sentLines
} from './auto-entry-rules'
import { type ChargeBasisRow, chargeBasisOf, chargeBasisSelect } from './carrier-charge-basis'
import {
  chargeAmounts,
  chargeLines,
  guidePurchaseLines,
  remittanceLines,
  keptAFee,
  lineSettlesNothing,
  type PriorLine,
  type RemittanceLineSettlement,
  settledBefore,
  settleRemittanceLine,
  surplusDecisionLines
} from './carrier-entry-rules'
import type { DraftLine } from './entry-rules'
import { grossExchangeView } from './exchange-gross'
import { LedgerService } from './ledger.service'
import { automaticEntryDate, dateToDay } from './period-rules'
import {
  lineBases,
  openReceivableCents,
  refundLines,
  restockCost,
  returnKeepsVatRight,
  returnLines,
  type ReturnReversal,
  type ReturnSettlement,
  reversalOf,
  type SettledLine,
  writeOffLines
} from './return-entry-rules'

export interface PostSourceInput {
  organizationId: string
  sourceType: FinanceSourceType
  sourceId: string
  kind: FinanceEventKind
  // When the event happened (ISO instant) when the source row does not say (a payment has no date of its own); a retry reads it
  // from the failure it is resolving
  occurredAt?: string
}

export interface PostSourceResult {
  outcome: FinancePostingOutcome
  entryId: string | null
  reason: FinancePostingFailureReason | null
}

// What the loader of an event answers: the entry it wants, or why not. `sourceDay` is the day the event happened, in the zone of the store.
type Candidate =
  | {
      kind: 'entry'
      sourceDay: string
      type: JournalEntryType
      sourceType: FinanceSourceType
      key: string
      memo: string
      result: AutoEntry
      // Written in the SAME transaction as the entry, only when this call wrote it (never on a replay): the facts the entry's figures depend on
      afterPost?: (tx: PrismaTransaction, entryId: string) => Promise<void>
    }
  | { kind: 'nothing' }
  | { kind: 'failed'; reason: FinancePostingFailureReason }

// What the posting reads of the settings of the books
type PostingSettings = { accountingStartDate: Date; recognizeSaleOn: string }

// What a line reported that is NOT in the books: the surplus held over the cap of its connection (E5b), kept out until a person decides it. The entry of the
// remittance, and what later entries read of it, work with what is left. The figure is the hold's, fixed when the remittance was confirmed.
const heldOf = (row: { surplusHold: { surplusCents: number } | null }): number =>
  row.surplusHold?.surplusCents ?? 0
const bookedOf = <
  T extends { reportedCents: number; surplusHold: { surplusCents: number } | null }
>(
  row: T
): T => ({ ...row, reportedCents: row.reportedCents - heldOf(row) })

const NOTHING: Candidate = { kind: 'nothing' }
const failed = (reason: FinancePostingFailureReason): Extract<Candidate, { kind: 'failed' }> => ({
  kind: 'failed',
  reason
})

// The key of the entry an event posts (the same the loaders use)
const keyOf = (input: PostSourceInput): string => {
  switch (input.kind) {
    case FinanceEventKind.PAYMENT:
      return FinancePostingKey.ORDER_PAYMENT(input.sourceId)
    case FinanceEventKind.SENT:
      return FinancePostingKey.ORDER_SENT(input.sourceId)
    case FinanceEventKind.SALE:
      return FinancePostingKey.ORDER_SALE(input.sourceId)
    case FinanceEventKind.CHARGES:
      return FinancePostingKey.SHIPMENT_CHARGES(input.sourceId)
    case FinanceEventKind.REMITTANCE_CONFIRM:
      return FinancePostingKey.REMITTANCE_CONFIRM(input.sourceId)
    case FinanceEventKind.REMITTANCE_VOID:
      return FinancePostingKey.REMITTANCE_VOID(input.sourceId)
    case FinanceEventKind.COD_WRITE_OFF:
      return FinancePostingKey.SHIPMENT_WRITE_OFF(input.sourceId)
    case FinanceEventKind.RETURN_RESTOCK:
      return FinancePostingKey.RETURN_RESTOCK(input.sourceId)
    case FinanceEventKind.ORDER_RETURN:
      return FinancePostingKey.ORDER_RETURN(input.sourceId)
    case FinanceEventKind.RETURN_REFUND:
      return FinancePostingKey.RETURN_REFUND(input.sourceId)
    case FinanceEventKind.ADJUST:
      return FinancePostingKey.MOVEMENT_ADJUST(input.sourceId)
    case FinanceEventKind.GUIDE_PURCHASE:
      return FinancePostingKey.GUIDE_PURCHASE(input.sourceId)
    case FinanceEventKind.GUIDE_PURCHASE_VOID:
      return FinancePostingKey.GUIDE_PURCHASE_VOID(input.sourceId)
    case FinanceEventKind.TRANSFER_WRITE_OFF:
      return FinancePostingKey.TRANSFER_LINE_WRITE_OFF(input.sourceId)
    case FinanceEventKind.SURPLUS_DECISION:
      // The source of a decision is the LINE the hold is of (one hold per line, one decision per hold): whatever races ends with one entry
      return FinancePostingKey.LINE_SURPLUS(input.sourceId)
  }
}

const POST_TRANSACTION = { maxWait: 10_000, timeout: 30_000 }

// The day an instant falls on in a time zone, 'YYYY-MM-DD'
export function dayInZone(instant: Date, timeZone: string): string {
  const format = (zone: string): string =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(instant)
  try {
    return format(timeZone)
  } catch {
    // A store with a zone the runtime does not know must not stop its books: the day is the UTC one, which is never off by more than
    // the offset of the zone, and the entry is still the one the key says
    return format('UTC')
  }
}

// Posts the automatic entry of ONE event of ONE source (TDD_18 §4.2, §6.1): loads the CURRENT rows, builds the entry with the pure
// rules, and writes it through the ledger under its key. Safe to run twice and to run late: the key says it was already done, and a
// source that cannot be posted leaves a `FinancePostingFailure` for a person to fix, never a silent gap. It never touches the
// operation of the business: it only reads the source.
@Injectable()
export class FinancePostingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly events: DomainEvents,
    private readonly logger: PinoLogger,
    private readonly jobContext: JobContext
  ) {
    this.logger.setContext(FinancePostingService.name)
  }

  // One unit of the books is one transaction in ONE context of the organization (a request joins its own): the entry, its failure row and
  // the triggers that advance the head and the balances of the ledger commit together, and the next unit opens its own context, so
  // an entry is never split between two
  private inTransaction<T>(
    organizationId: string,
    work: (tx: PrismaTransaction) => Promise<T>,
    options: { maxWait: number; timeout: number }
  ): Promise<T> {
    return this.jobContext.inOrganizationOrRequest(
      organizationId,
      () => this.prisma.transaction(work, options),
      options
    )
  }

  async post(input: PostSourceInput): Promise<PostSourceResult> {
    let result: PostSourceResult
    try {
      result = await this.inTransaction(
        input.organizationId,
        async tx => {
          await this.lockSource(tx, input)
          // Read under the lock: a close or a change of `recognizeSaleOn` that happened while this job waited is the one decided on
          const settings = await tx.financeSettings.findUnique({
            where: { organizationId: input.organizationId },
            select: { accountingStartDate: true, lockedThrough: true, recognizeSaleOn: true }
          })
          // An organization that has not set the books up has nothing to post to
          if (settings === null) return this.done(FinancePostingOutcome.NOTHING_TO_POST)
          const outcome = await this.decide(tx, input, settings)
          // The failure row moves in the same transaction and under the same lock as the entry: a stale answer of a slower job can
          // neither reopen what another one just posted nor close what it did not
          await this.settle(tx, input, outcome)
          return outcome
        },
        POST_TRANSACTION
      )
    } catch (error) {
      // The ledger's own refusal (a period closed a moment ago, a dimension that is gone) is a failure a person sees; anything else
      // is the job's to retry (the database was down), so it travels up
      if (error instanceof PlatformException) {
        this.logger.warn({ code: error.code, ...input }, 'the ledger refused an automatic entry')
        result = {
          outcome: FinancePostingOutcome.FAILED,
          entryId: null,
          reason: FinancePostingFailureReason.LEDGER_REFUSED
        }
      } else {
        throw error
      }
    }

    // The ledger refused and the transaction rolled back with its lock: the failure is recorded in a transaction of its own, unless
    // another job posted the entry while this one was out of the lock (a period reopened and a retry that got through)
    if (result.reason === FinancePostingFailureReason.LEDGER_REFUSED) {
      const refused = result
      result = await this.inTransaction(
        input.organizationId,
        async tx => {
          await this.lockSource(tx, input)
          const existsId = await this.entryUnderKey(tx, input)
          const settled =
            existsId === null ? refused : this.done(FinancePostingOutcome.REPLAYED, existsId)
          await this.settle(tx, input, settled)
          return settled
        },
        POST_TRANSACTION
      )
    }
    // E1 is what a prepaid sale waits for: once the advance is there the sale is posted now, not left until someone asks (it posts
    // nothing when the order is not delivered yet)
    if (
      input.kind === FinanceEventKind.PAYMENT &&
      result.outcome === FinancePostingOutcome.POSTED
    ) {
      try {
        await this.post({ ...input, kind: FinanceEventKind.SALE })
      } catch (error) {
        // E1 is committed and must stay the answer of this job: the sale has its own job and its own failure row
        this.logger.warn(
          { ...input, errorName: errorName(error) },
          'the sale that waited for a payment could not be posted'
        )
      }
    }
    // E4 is what a remittance of the guide waits for (its payable is the estimate the remittance settles): once it is posted, the
    // remittances that settled the guide and could not post are asked again
    // (also when the entry was already there: a job that died after the commit and before this re-ask is retried and must still do it)
    // E3 is the other thing it waits for (the receivable the cash clears): the same re-ask when the sale is posted
    if (
      (input.kind === FinanceEventKind.CHARGES || input.kind === FinanceEventKind.SALE) &&
      (result.outcome === FinancePostingOutcome.POSTED ||
        result.outcome === FinancePostingOutcome.REPLAYED)
    ) {
      await this.repostRemittancesOf(input)
    }
    return result
  }

  // What an event WOULD do now, with nothing written: PENDING when its entry would be posted (it has none yet), FAILED with its reason when
  // the books cannot post it, and the same answers as `post` for the rest (replayed, nothing to post, before the start). The sweep asks
  // this before it queues a source, so that what it counts as unposted is exactly what a job would post or fail on. It takes no lock and
  // records nothing: it never touches a failure row either.
  async preview(input: PostSourceInput): Promise<PostSourceResult> {
    return this.inTransaction(
      input.organizationId,
      async tx => {
        const settings = await tx.financeSettings.findUnique({
          where: { organizationId: input.organizationId },
          select: { accountingStartDate: true, lockedThrough: true, recognizeSaleOn: true }
        })
        if (settings === null) return this.done(FinancePostingOutcome.NOTHING_TO_POST)
        return this.decide(tx, input, settings, true)
      },
      POST_TRANSACTION
    )
  }

  // For a job that ran out of attempts on an error of the infrastructure: the source is put on the list of failures, so that it is not
  // lost in the dead-letter queue where no person looks
  async markUnposted(input: PostSourceInput): Promise<void> {
    await this.inTransaction(
      input.organizationId,
      async tx => {
        await this.lockSource(tx, input)
        // A failure that is open says more than this does (its reason, its date), and a source that was posted meanwhile is not a failure
        const open = await tx.financePostingFailure.findFirst({
          where: {
            organizationId: input.organizationId,
            sourceType: input.sourceType,
            sourceId: input.sourceId,
            eventKind: input.kind,
            OR: [{ resolvedAt: null }, { dismissedAt: { not: null } }]
          },
          select: { id: true }
        })
        const posted = await this.entryUnderKey(tx, input)
        // A failure that a person dismissed is closed for good: it is not opened again here either
        if (open !== null || posted !== null) return
        await this.recordFailure(tx, input, FinancePostingFailureReason.NOT_QUEUED)
      },
      POST_TRANSACTION
    )
  }

  private async decide(
    tx: PrismaTransaction,
    input: PostSourceInput,
    settings: { accountingStartDate: Date; lockedThrough: Date | null; recognizeSaleOn: string },
    dryRun = false
  ): Promise<PostSourceResult> {
    // A job that pairs an event with a source of another kind has nothing to read: nothing is posted under a wrong key
    if (FinanceEventSource[input.kind] !== input.sourceType) {
      return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    }
    // An entry under the key is the answer, whatever the books look like now (an account unmapped since, an order returned since): a
    // job that comes late must not turn a posted entry into a failure
    const postedId = await this.entryUnderKey(tx, input)
    if (postedId !== null) return this.done(FinancePostingOutcome.REPLAYED, postedId)
    // E6 is not a new entry built from rows: it reverses the one E5 wrote
    if (input.kind === FinanceEventKind.REMITTANCE_VOID) {
      return this.reverseRemittance(
        tx,
        input,
        {
          accountingStartDate: dateToDay(settings.accountingStartDate),
          lockedThrough: settings.lockedThrough === null ? null : dateToDay(settings.lockedThrough)
        },
        dryRun
      )
    }
    if (input.kind === FinanceEventKind.GUIDE_PURCHASE_VOID) {
      return this.reverseGuidePurchase(
        tx,
        input,
        {
          accountingStartDate: dateToDay(settings.accountingStartDate),
          lockedThrough: settings.lockedThrough === null ? null : dateToDay(settings.lockedThrough)
        },
        dryRun
      )
    }
    const candidate = await this.load(tx, input, settings)
    if (candidate.kind === 'nothing') return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    if (candidate.kind === 'failed') {
      return { outcome: FinancePostingOutcome.FAILED, entryId: null, reason: candidate.reason }
    }
    if (!candidate.result.ok) {
      return {
        outcome: FinancePostingOutcome.FAILED,
        entryId: null,
        reason: candidate.result.reason
      }
    }
    const lines = candidate.result.lines
    if (lines.length === 0) return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    return this.write(
      tx,
      input,
      candidate,
      lines,
      {
        accountingStartDate: dateToDay(settings.accountingStartDate),
        lockedThrough: settings.lockedThrough === null ? null : dateToDay(settings.lockedThrough)
      },
      dryRun
    )
  }

  private async settle(
    tx: PrismaTransaction,
    input: PostSourceInput,
    result: PostSourceResult
  ): Promise<void> {
    if (result.outcome === FinancePostingOutcome.FAILED && result.reason !== null) {
      await this.recordFailure(tx, input, result.reason)
    } else {
      await this.resolveFailure(tx, input)
    }
  }

  private done(outcome: FinancePostingOutcome, entryId: string | null = null): PostSourceResult {
    return { outcome, entryId, reason: null }
  }

  // The events of one order are processed one after the other, so the decision "E2 or straight from inventory" is taken on a
  // settled state. A transaction-level advisory lock, taken on the order, not on the organization: other sources run in parallel.
  private async lockSource(tx: PrismaTransaction, input: PostSourceInput): Promise<void> {
    const scope = FinanceLockScopes.POSTING(input.organizationId, input.sourceType, input.sourceId)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`
  }

  private async write(
    tx: PrismaTransaction,
    input: PostSourceInput,
    candidate: Extract<Candidate, { kind: 'entry' }>,
    lines: DraftLine[],
    calendar: { accountingStartDate: string; lockedThrough: string | null },
    dryRun = false
  ): Promise<PostSourceResult> {
    // The key may already hold the entry, dated when it was first posted: a retry after a close must not be refused for a date that
    // moved. What is compared is the content the key stands for, and another content is a bug that is never overwritten.
    const existing = await tx.journalEntry.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId: input.organizationId,
          idempotencyKey: candidate.key
        }
      },
      select: { id: true, totalCents: true }
    })
    if (existing !== null) {
      // An entry already under this key is the one this event posted: the accountant may have re-mapped an account since, and the entry
      // is immutable, so what is compared is the AMOUNT the key stands for. Another amount is a bug and is never overwritten.
      const wanted = lines.reduce((sum, line) => sum + line.debitCents, 0)
      const same = existing.totalCents === wanted
      return same
        ? this.done(FinancePostingOutcome.REPLAYED, existing.id)
        : {
            outcome: FinancePostingOutcome.FAILED,
            entryId: existing.id,
            reason: FinancePostingFailureReason.KEY_CONTENT_MISMATCH
          }
    }

    const date = automaticEntryDate(candidate.sourceDay, calendar)
    if (!date.post) return this.done(FinancePostingOutcome.BEFORE_START)
    // A preview stops where the entry would be written
    if (dryRun) return this.done(FinancePostingOutcome.PENDING)
    const posted = await this.ledger.post(
      {
        organizationId: input.organizationId,
        entryDate: date.entryDate,
        type: candidate.type,
        sourceType: candidate.sourceType,
        sourceId: input.sourceId,
        sourceDate: candidate.sourceDay,
        idempotencyKey: candidate.key,
        memo: candidate.memo,
        origin: EntryOrigin.SYSTEM,
        createdBy: null,
        lines
      },
      tx
    )
    if (!posted.replayed && candidate.afterPost !== undefined) {
      await candidate.afterPost(tx, posted.id)
    }
    return this.done(
      posted.replayed ? FinancePostingOutcome.REPLAYED : FinancePostingOutcome.POSTED,
      posted.id
    )
  }

  // ------------------------------------------------------------------------------------------------------------------------
  // The loaders: one per event, each answering from the current rows

  private async load(
    tx: PrismaTransaction,
    input: PostSourceInput,
    settings: { accountingStartDate: Date; recognizeSaleOn: string }
  ): Promise<Candidate> {
    const recognizeSaleOn = settings.recognizeSaleOn
    switch (input.kind) {
      case FinanceEventKind.PAYMENT:
        return this.loadPayment(tx, input)
      case FinanceEventKind.SENT:
        return this.loadSent(tx, input, recognizeSaleOn)
      case FinanceEventKind.SALE:
        return this.loadSale(tx, input, recognizeSaleOn)
      case FinanceEventKind.ADJUST:
        return this.loadAdjustment(tx, input)
      case FinanceEventKind.TRANSFER_WRITE_OFF:
        return this.loadTransferWriteOff(tx, input)
      case FinanceEventKind.CHARGES:
        return this.loadCharges(tx, input)
      case FinanceEventKind.REMITTANCE_CONFIRM:
        return this.loadRemittanceConfirm(
          tx,
          input,
          dateToDay(settings.accountingStartDate),
          recognizeSaleOn
        )
      case FinanceEventKind.SURPLUS_DECISION:
        return this.loadSurplusDecision(tx, input)
      case FinanceEventKind.COD_WRITE_OFF:
        return this.loadWriteOff(
          tx,
          input,
          dateToDay(settings.accountingStartDate),
          recognizeSaleOn
        )
      case FinanceEventKind.RETURN_RESTOCK:
        return this.loadReturn(tx, input, settings)
      case FinanceEventKind.ORDER_RETURN:
        return this.loadOrderReturn(tx, input, settings)
      case FinanceEventKind.RETURN_REFUND:
        return this.loadReturnRefund(tx, input)
      case FinanceEventKind.GUIDE_PURCHASE:
        return this.loadGuidePurchase(tx, input)
      default:
        return NOTHING
    }
  }

  private async accountsOf(tx: PrismaTransaction, organizationId: string): Promise<RoleAccounts> {
    const mappings = await tx.accountRoleMapping.findMany({
      where: { organizationId },
      select: { role: true, accountId: true }
    })
    const usable = await tx.ledgerAccount.findMany({
      where: {
        organizationId,
        id: { in: mappings.map(mapping => mapping.accountId) },
        active: true,
        isPostable: true
      },
      select: { id: true }
    })
    const ok = new Set(usable.map(account => account.id))
    const byRole = new Map(
      mappings.filter(mapping => ok.has(mapping.accountId)).map(m => [m.role, m.accountId])
    )
    // A role whose account was switched off is as good as unmapped: the person fixes the mapping
    return (role: AccountRole): string | null => byRole.get(role) ?? null
  }

  // An order as its sale reads it: at the full price when it is the replacement of an exchange made that way, as it was posted otherwise
  private saleView(order: NonNullable<Awaited<ReturnType<FinancePostingService['orderOf']>>>) {
    return grossExchangeView({
      exchangeCreditMode: order.exchangeCreditMode,
      subtotalCents: order.subtotalCents,
      shippingCents: order.shippingCents,
      discountCents: order.discountCents,
      totalCents: order.totalCents,
      taxCents: order.taxCents,
      pricesIncludeTax: order.pricesIncludeTax,
      taxRounding: order.taxRounding,
      shippingTaxRateBps: order.shippingTaxRateBps,
      lines: order.items
    })
  }

  private async orderOf(tx: PrismaTransaction, organizationId: string, orderId: string) {
    return tx.order.findFirst({
      where: { id: orderId, store: { organizationId } },
      select: {
        id: true,
        storeId: true,
        status: true,
        subtotalCents: true,
        shippingCents: true,
        discountCents: true,
        totalCents: true,
        taxCents: true,
        pricesIncludeTax: true,
        taxRounding: true,
        shippingTaxRateBps: true,
        exchangeCreditMode: true,
        paymentMethod: true,
        paymentStatus: true,
        carrierConnectionId: true,
        shippedAt: true,
        deliveredAt: true,
        store: { select: { timezone: true } },
        items: {
          select: {
            id: true,
            quantity: true,
            unitPriceCents: true,
            taxCents: true,
            taxTreatment: true,
            taxRateBps: true
          }
        }
      }
    })
  }

  // The cost of what left for an order: the ISSUE movements it made, at the cost each carried
  private async issuedCost(tx: PrismaTransaction, storeId: string, orderId: string) {
    const movements = await tx.inventoryMovement.findMany({
      where: {
        storeId,
        type: InventoryMovementType.ISSUE,
        referenceType: InventoryReferenceType.ORDER,
        referenceId: orderId
      },
      select: { quantity: true, unitCostCents: true, valueCents: true }
    })
    return issueCost(movements)
  }

  // E1: the order is paid and it is not cash on delivery
  private async loadPayment(tx: PrismaTransaction, input: PostSourceInput): Promise<Candidate> {
    const order = await this.orderOf(tx, input.organizationId, input.sourceId)
    if (order === null) return NOTHING
    // No money came in (a replacement covered by a credit, a full discount): there is no payment to record and no account to receive it,
    // so an unmapped or inactive account of the method is not a failure of this order
    if (order.totalCents === 0) return NOTHING
    if (
      order.paymentStatus !== (PaymentStatus.COMPLETED as string) ||
      order.paymentMethod === (PaymentMethod.CASH_ON_DELIVERY as string) ||
      order.status === (OrderStatus.CANCELLED as string)
    ) {
      return NOTHING
    }
    const paying = await this.paymentAccountOf(tx, input.organizationId, order)
    if (paying.kind === 'failed') return paying
    const accounts = await this.accountsOf(tx, input.organizationId)
    const when = input.occurredAt === undefined ? new Date() : new Date(input.occurredAt)
    return {
      kind: 'entry',
      sourceDay: dayInZone(when, order.store.timezone),
      type: JournalEntryType.SALE,
      sourceType: FinanceSourceType.ORDER,
      key: FinancePostingKey.ORDER_PAYMENT(order.id),
      memo: FinanceAutoMemo.PAYMENT,
      result: orderPaymentLines({
        accounts,
        paymentAccountId: paying.accountId,
        totalCents: order.totalCents,
        storeId: order.storeId
      })
    }
  }

  // The account a payment method receives into (PaymentMethodAccount; a store's own wins over the organization's), checked to be usable. Cash on
  // delivery is not a destination: the money came with a remittance into the account the owner chose, so a refund of such an order is paid
  // from the default bank account [ACCOUNTANT].
  private async paymentAccountOf(
    tx: PrismaTransaction,
    organizationId: string,
    order: { storeId: string; paymentMethod: string }
  ): Promise<
    { kind: 'account'; accountId: string } | { kind: 'failed'; reason: FinancePostingFailureReason }
  > {
    if (order.paymentMethod === (PaymentMethod.CASH_ON_DELIVERY as string)) {
      const bank = (await this.accountsOf(tx, organizationId))(AccountRole.BANK_DEFAULT)
      return bank === null
        ? failed(FinancePostingFailureReason.PAYMENT_ACCOUNT_MISSING)
        : { kind: 'account', accountId: bank }
    }
    const methods = await tx.paymentMethodAccount.findMany({
      where: {
        organizationId,
        paymentMethod: order.paymentMethod,
        OR: [{ storeId: order.storeId }, { storeId: null }]
      },
      select: { storeId: true, accountId: true }
    })
    const chosen = methods.find(m => m.storeId !== null) ?? methods[0]
    if (chosen === undefined)
      return { kind: 'failed', reason: FinancePostingFailureReason.PAYMENT_ACCOUNT_MISSING }
    const account = await tx.ledgerAccount.findFirst({
      where: { id: chosen.accountId, organizationId },
      select: { active: true, isPostable: true }
    })
    if (account === null || !account.active || !account.isPostable) {
      return failed(FinancePostingFailureReason.ACCOUNT_INACTIVE)
    }
    return { kind: 'account', accountId: chosen.accountId }
  }

  // E14: the refund a person paid out when completing a return (the amount they recorded, never one computed here). The money leaves the
  // account the order's payment came into and the customer's advance is settled by it. It does not wait for E8: the advance it settles
  // is E1's (a parcel that never became a sale) or E8's, and the account balances whichever posts first.
  private async loadReturnRefund(
    tx: PrismaTransaction,
    input: PostSourceInput
  ): Promise<Candidate> {
    const found = await tx.orderReturn.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        id: true,
        storeId: true,
        orderId: true,
        status: true,
        refundAmountCents: true,
        store: { select: { timezone: true } }
      }
    })
    if (
      found === null ||
      found.status !== (OrderReturnStatus.COMPLETED as string) ||
      found.refundAmountCents === null ||
      found.refundAmountCents <= 0
    ) {
      return NOTHING
    }
    const order = await this.orderOf(tx, input.organizationId, found.orderId)
    if (order === null) return NOTHING
    const paying = await this.paymentAccountOf(tx, input.organizationId, order)
    if (paying.kind === 'failed') return paying
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: this.dayOfJob(input, found.store.timezone),
      type: JournalEntryType.SALE_RETURN,
      sourceType: FinanceSourceType.RETURN,
      key: FinancePostingKey.RETURN_REFUND(found.id),
      memo: FinanceAutoMemo.RETURN_REFUND,
      result: refundLines({
        accounts,
        paymentAccountId: paying.accountId,
        refundCents: found.refundAmountCents,
        storeId: order.storeId
      })
    }
  }

  // E2: the goods left. Skipped when the sale is recognized at shipping (E3 then posts the cost), and when the sale entry already took
  // the cost straight from inventory (a sale that did not wait for this one): the cost is taken out once.
  private async loadSent(
    tx: PrismaTransaction,
    input: PostSourceInput,
    recognizeSaleOn: string
  ): Promise<Candidate> {
    if (recognizeSaleOn === (SaleRecognition.SHIPPED as string)) return NOTHING
    const order = await this.orderOf(tx, input.organizationId, input.sourceId)
    if (order === null || order.shippedAt === null) return NOTHING
    if (order.status === (OrderStatus.CANCELLED as string)) return NOTHING
    const saleExists = await tx.journalEntry.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId: input.organizationId,
          idempotencyKey: FinancePostingKey.ORDER_SALE(order.id)
        }
      },
      select: { id: true }
    })
    if (saleExists !== null) return NOTHING
    const cost = await this.issuedCost(tx, order.storeId, order.id)
    if (!cost.ok) return failed(cost.reason)
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(order.shippedAt, order.store.timezone),
      type: JournalEntryType.SALE_SHIPMENT,
      sourceType: FinanceSourceType.ORDER,
      key: FinancePostingKey.ORDER_SENT(order.id),
      memo: FinanceAutoMemo.SENT,
      result: sentLines({ accounts, costCents: cost.costCents, storeId: order.storeId })
    }
  }

  // E3: the sale is recognized, at delivery or at shipping by the setting
  private async loadSale(
    tx: PrismaTransaction,
    input: PostSourceInput,
    recognizeSaleOn: string
  ): Promise<Candidate> {
    const order = await this.orderOf(tx, input.organizationId, input.sourceId)
    if (order === null) return NOTHING
    const onShipped = recognizeSaleOn === (SaleRecognition.SHIPPED as string)
    const when = onShipped ? order.shippedAt : order.deliveredAt
    // The moment has not come (no date of it) or the order was cancelled: there is nothing to recognize. An order that passed the moment
    // and was RETURNED since is still a sale: its return is E8, and the sale must exist for the return to reverse it
    if (when === null || order.status === (OrderStatus.CANCELLED as string)) return NOTHING

    // The replacement of an exchange made at the full price is a sale at the full price: the credit of the return pays part of it from the
    // customer's advances (`grossExchangeView`); every other order, and every replacement made before the mode existed, is read as posted
    const view = this.saleView(order)
    if (!view.ok) return failed(view.reason)
    const amounts = saleAmounts(view.order)
    if (!amounts.ok) return failed(amounts.reason)

    const isCod = order.paymentMethod === (PaymentMethod.CASH_ON_DELIVERY as string)
    let collection: Parameters<typeof saleLines>[0]['collection']
    if (order.totalCents === 0) {
      // Nothing to collect (the replacement of an exchange whose credit covers it, an order with a full discount): no money is owed by a
      // customer or a carrier, E1 had nothing to receive and wrote no entry, so there is no advance to clear, no receivable to open and
      // no credit sale to refuse. The debit of the sale is zero and the entry holds the cost of what left, the only figure such an order
      // has (revenue, shipping and tax add up to the total, so they are zero). Waiting for an E1 that can never exist left the sale as
      // source_not_ready for good and the close of the period blocked (QA HC-138). The treatment of an exchange as such is the
      // accountant's, see the plan.
      collection = { kind: 'advance' }
    } else if (isCod) {
      const shipment = await tx.shipment.findFirst({
        where: {
          orderId: order.id,
          storeId: order.storeId,
          kind: ShipmentKind.OUTBOUND,
          status: { notIn: [...ShipmentInactiveStatuses] }
        },
        orderBy: { createdAt: 'desc' },
        select: { connectionId: true }
      })
      const carrierConnectionId = shipment?.connectionId ?? order.carrierConnectionId
      if (carrierConnectionId === null) return failed(FinancePostingFailureReason.CARRIER_MISSING)
      collection = { kind: 'carrier', carrierConnectionId }
    } else if (
      order.paymentStatus === (PaymentStatus.COMPLETED as string) ||
      order.paymentStatus === (PaymentStatus.REFUNDED as string)
    ) {
      // The advance is cleared only when E1 put it there: a debit of an advance that was never credited (a payment before the start of the
      // books, or an E1 that failed) would leave the account negative for good. The payment event posts E1 and queues the sale again.
      // A REFUNDED payment is a paid one that went back (a return after delivery, or a refund before it): the money WAS received, E1 holds
      // it, and the refund is E14's, so the sale clears the advance as always
      const advance = await tx.journalEntry.findUnique({
        where: {
          organizationId_idempotencyKey: {
            organizationId: input.organizationId,
            idempotencyKey: FinancePostingKey.ORDER_PAYMENT(order.id)
          }
        },
        select: { id: true }
      })
      if (advance === null) {
        // A refunded payment never gets its advance later (E1 posts only a completed payment): waiting changes nothing, so a person is told
        // [ACCOUNTANT] (HC-105). A payment that is still completed does wait for its E1
        return failed(
          order.paymentStatus === (PaymentStatus.REFUNDED as string)
            ? FinancePostingFailureReason.PAYMENT_REFUNDED
            : FinancePostingFailureReason.SOURCE_NOT_READY
        )
      }
      collection = { kind: 'advance' }
    } else {
      // Not collected on delivery and not paid: a sale on credit, which the MVP does not build (TDD_18 §4.2 E3). It is a failure a
      // person sees, never an invented receivable; the payment event posts it again once the order is paid
      return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    }

    // The cost clears what E2 put in transit when it was posted, to the cent; else it leaves inventory itself
    const sent = await tx.journalEntry.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId: input.organizationId,
          idempotencyKey: FinancePostingKey.ORDER_SENT(order.id)
        }
      },
      select: { totalCents: true }
    })
    let costCents: number
    if (sent === null) {
      const cost = await this.issuedCost(tx, order.storeId, order.id)
      if (!cost.ok) return failed(cost.reason)
      costCents = cost.costCents
    } else {
      costCents = sent.totalCents
    }
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(when, order.store.timezone),
      type: JournalEntryType.SALE,
      sourceType: FinanceSourceType.ORDER,
      key: FinancePostingKey.ORDER_SALE(order.id),
      memo: FinanceAutoMemo.SALE,
      result: saleLines({
        accounts,
        amounts: amounts.amounts,
        collection,
        costCents,
        costFromTransit: sent !== null,
        advanceConsumedCents: view.creditConsumedCents,
        storeId: order.storeId
      })
    }
  }

  // E7: a person wrote off the difference of a guide that did not match its remittance. The amount is what the books still hold as owed by
  // the carrier for the guide: what it had to collect less what each confirmed remittance cleared (the same settlement E5 made), so the
  // entry follows the books and not a figure typed by a person. A surplus is written the other way round.
  private async loadWriteOff(
    tx: PrismaTransaction,
    input: PostSourceInput,
    accountingStartDate: string,
    recognizeSaleOn: string
  ): Promise<Candidate> {
    const shipment = await tx.shipment.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        storeId: true,
        orderId: true,
        connectionId: true,
        codStatus: true,
        deliveredAt: true,
        ...chargeBasisSelect,
        store: { select: { timezone: true } },
        connection: { select: { remittanceDeductsFee: true } }
      }
    })
    if (
      shipment === null ||
      shipment.codStatus !== (CodStatus.WRITTEN_OFF as string) ||
      shipment.codAmountCents === null
    ) {
      return NOTHING
    }
    // The receivable is there only when E3 put it there (or the guide was delivered before the books began, and the opening balance
    // holds it): a sale that is not posted yet makes this wait, it never clears a receivable that does not exist
    const awaiting = await this.ordersAwaitingSale(
      tx,
      input.organizationId,
      [
        {
          orderId: shipment.orderId,
          storeId: shipment.storeId,
          deliveredAt: shipment.deliveredAt,
          timezone: shipment.store.timezone
        }
      ],
      accountingStartDate,
      recognizeSaleOn
    )
    if (awaiting) return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    const lines = await tx.codRemittanceLine.findMany({
      where: {
        shipmentId: input.sourceId,
        storeId: shipment.storeId,
        excluded: false,
        outcome: { in: [...SettlingOutcomes] },
        remittance: { storeId: shipment.storeId, status: RemittanceStatus.CONFIRMED }
      },
      orderBy: [{ remittance: { confirmedAt: 'asc' } }, { remittanceId: 'asc' }],
      select: {
        remittanceId: true,
        reportedCents: true,
        reportedFeeCents: true,
        surplusHold: { select: { surplusCents: true } },
        settlement: { select: { reportedCents: true, deductedCents: true, keptFee: true } }
      }
    })
    // What each remittance cleared is in its entry: one that is not posted yet makes this wait
    // A remittance whose lines settle nothing posts no entry: it is not waited for
    const wanted = [
      ...new Set(
        lines
          .map(bookedOf)
          .filter(line => !lineSettlesNothing(line, shipment.connection.remittanceDeductsFee))
          .map(line => FinancePostingKey.REMITTANCE_CONFIRM(line.remittanceId))
      )
    ]
    const postedKeys = await tx.journalEntry.findMany({
      where: { organizationId: input.organizationId, idempotencyKey: { in: wanted } },
      select: { idempotencyKey: true }
    })
    if (postedKeys.length < wanted.length)
      return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    const chargesKey = FinancePostingKey.SHIPMENT_CHARGES(input.sourceId)
    const payables = await this.payablesOfCharges(tx, input.organizationId, [chargesKey])
    const estimate = this.estimateOf(
      payables.get(chargesKey),
      accountingStartDate,
      shipment,
      shipment.store.timezone
    )
    if (estimate === null) return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    const deducts = shipment.connection.remittanceDeductsFee
    // What each remittance cleared is what its entry posted (the stored figure), never rebuilt from rows that may have changed since (A12)
    const settled: SettledLine[] = settledBefore(lines.map(bookedOf), {
      estimateCents: estimate,
      deductsFee: deducts,
      grossCents: shipment.codAmountCents
    }).settled
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: this.dayOfJob(input, shipment.store.timezone),
      type: JournalEntryType.COD_WRITE_OFF,
      sourceType: FinanceSourceType.SHIPMENT,
      key: FinancePostingKey.SHIPMENT_WRITE_OFF(input.sourceId),
      memo: FinanceAutoMemo.COD_WRITE_OFF,
      result: writeOffLines({
        accounts,
        carrierConnectionId: shipment.connectionId,
        openCents: openReceivableCents(shipment.codAmountCents, settled),
        storeId: shipment.storeId
      })
    }
  }

  // The day the job says the event happened (the action of a person has no date column of its own), else today
  private dayOfJob(input: PostSourceInput, timeZone: string): string {
    const when = input.occurredAt === undefined ? new Date() : new Date(input.occurredAt)
    return dayInZone(Number.isNaN(when.getTime()) ? new Date() : when, timeZone)
  }

  // E8: a return was received. What the units that came back give back of the sale (revenue and tax, in proportion), and the cost of
  // the units put back on the shelf. The returns of an order are posted in the order they were received, so the running total of units
  // back makes the parts add up to the sale to the cent.
  private async loadReturn(
    tx: PrismaTransaction,
    input: PostSourceInput,
    settings: PostingSettings
  ): Promise<Candidate> {
    const found = await tx.orderReturn.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        id: true,
        storeId: true,
        orderId: true,
        status: true,
        receivedAt: true,
        lines: { select: { orderItemId: true, quantity: true } },
        store: { select: { timezone: true } }
      }
    })
    if (
      found === null ||
      found.receivedAt === null ||
      !hasReceivedUnits(found.status as OrderReturnStatus)
    ) {
      return NOTHING
    }
    const earlier = await tx.orderReturn.findMany({
      where: {
        storeId: found.storeId,
        orderId: found.orderId,
        status: { in: [OrderReturnStatus.RECEIVED, OrderReturnStatus.COMPLETED] },
        receivedAt: { not: null },
        OR: [
          { receivedAt: { lt: found.receivedAt } },
          { receivedAt: found.receivedAt, id: { lt: found.id } }
        ]
      },
      select: { lines: { select: { orderItemId: true, quantity: true } } }
    })
    return this.returnEntry(tx, input, settings, {
      orderId: found.orderId,
      returned: this.unitsBy(found.lines),
      before: this.unitsBy(earlier.flatMap(row => row.lines)),
      restock: { type: InventoryReferenceType.RETURN, id: found.id },
      sourceDay: dayInZone(found.receivedAt, found.store.timezone),
      key: FinancePostingKey.RETURN_RESTOCK(found.id),
      memo: FinanceAutoMemo.RETURN_RESTOCK,
      sourceType: FinanceSourceType.RETURN
    })
  }

  // E8, the order as a whole: a parcel that came back, or a delivered order an agent put back, with no return row. Every unit is back.
  // An order that has received returns is theirs (each posts its own part), so this posts nothing for it.
  private async loadOrderReturn(
    tx: PrismaTransaction,
    input: PostSourceInput,
    settings: PostingSettings
  ): Promise<Candidate> {
    const order = await this.orderOf(tx, input.organizationId, input.sourceId)
    if (order === null || order.status !== (OrderStatus.RETURNED as string)) return NOTHING
    const withReturns = await tx.orderReturn.count({
      where: {
        storeId: order.storeId,
        orderId: order.id,
        status: { in: [OrderReturnStatus.RECEIVED, OrderReturnStatus.COMPLETED] }
      }
    })
    if (withReturns > 0) return NOTHING
    return this.returnEntry(tx, input, settings, {
      orderId: order.id,
      returned: new Map(order.items.map(item => [item.id, item.quantity])),
      before: new Map(),
      restock: { type: InventoryReferenceType.ORDER, id: order.id },
      sourceDay: this.dayOfJob(input, order.store.timezone),
      key: FinancePostingKey.ORDER_RETURN(order.id),
      memo: FinanceAutoMemo.ORDER_RETURN,
      sourceType: FinanceSourceType.ORDER
    })
  }

  private unitsBy(
    lines: readonly { orderItemId: string; quantity: number }[]
  ): Map<string, number> {
    const units = new Map<string, number>()
    for (const line of lines)
      units.set(line.orderItemId, (units.get(line.orderItemId) ?? 0) + line.quantity)
    return units
  }

  private async returnEntry(
    tx: PrismaTransaction,
    input: PostSourceInput,
    settings: PostingSettings,
    facts: {
      orderId: string
      returned: ReadonlyMap<string, number>
      before: ReadonlyMap<string, number>
      restock: { type: InventoryReferenceType; id: string }
      sourceDay: string
      key: string
      memo: string
      sourceType: FinanceSourceType
    }
  ): Promise<Candidate> {
    const order = await this.orderOf(tx, input.organizationId, facts.orderId)
    if (order === null) return NOTHING
    const startDay = dateToDay(settings.accountingStartDate)
    const onShipped = settings.recognizeSaleOn === (SaleRecognition.SHIPPED as string)
    const recognizedAt = onShipped ? order.shippedAt : order.deliveredAt
    const recognized = recognizedAt !== null
    const saleExists =
      (await this.entryOf(tx, input.organizationId, FinancePostingKey.ORDER_SALE(order.id))) !==
      null
    // What the return reverses must be there: a sale of the books that is not posted yet makes this wait; a sale from before the books
    // began is in the opening balance, and its return reverses against it
    if (recognized && !saleExists && dayInZone(recognizedAt, order.store.timezone) >= startDay) {
      return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    }
    // Before the sale the goods are in transit (E2): the same wait for it, unless they left before the books began
    if (!recognized) {
      const sentExists =
        (await this.entryOf(tx, input.organizationId, FinancePostingKey.ORDER_SENT(order.id))) !==
        null
      const shippedBefore =
        order.shippedAt === null || dayInZone(order.shippedAt, order.store.timezone) < startDay
      if (order.shippedAt !== null && !sentExists && !shippedBefore) {
        return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
      }
    }

    let reversal: ReturnReversal | null = null
    let shipping: ReturnReversal | null = null
    if (recognized) {
      // The return of the replacement of an exchange gives back what its sale recognized, at the full price (`grossExchangeView`)
      const view = this.saleView(order)
      if (!view.ok) return failed(view.reason)
      const sold = view.order
      const bases = lineBases({
        subtotalCents: sold.subtotalCents,
        shippingCents: sold.shippingCents,
        discountCents: sold.discountCents,
        totalCents: sold.totalCents,
        taxCents: sold.taxCents,
        pricesIncludeTax: sold.pricesIncludeTax,
        lines: sold.lines.map((line, index) => ({
          orderItemId: order.items[index]?.id ?? '',
          quantity: line.quantity,
          unitPriceCents: line.unitPriceCents,
          taxCents: line.taxCents
        }))
      })
      if (!bases.ok) return failed(bases.reason)
      const reversed = reversalOf({
        bases: bases.lines,
        before: facts.before,
        returned: facts.returned
      })
      if (!reversed.ok) return failed(reversed.reason)
      reversal = reversed.reversal
      // The shipping fee goes with the receivable of a guide that will never be remitted, once the order is back in full
      const backInFull = order.items.every(
        item =>
          (facts.before.get(item.id) ?? 0) + (facts.returned.get(item.id) ?? 0) >= item.quantity
      )
      const sale = saleAmounts(sold)
      if (!sale.ok) return failed(sale.reason)
      if (backInFull) {
        const lineTax = sold.lines.reduce((sum, line) => sum + (line.taxCents ?? 0), 0)
        shipping = {
          netCents: sale.amounts.shippingNetCents,
          vatCents: sale.amounts.vatCents - lineTax
        }
      }
    }

    // The units put back on the shelf, at the cost their movements carry (a unit that came back with no cost cannot be valued)
    const movements = await tx.inventoryMovement.findMany({
      where: {
        storeId: order.storeId,
        type: InventoryMovementType.RETURN_IN,
        referenceType: facts.restock.type,
        referenceId: facts.restock.id
      },
      select: { productId: true, variantId: true, quantity: true, unitCostCents: true }
    })
    // A unit that comes back is stored with no cost (the engine values it at the level's average): it is valued at what the sale took it
    // out at, the cost of the ISSUE movements of the order
    const issued =
      movements.some(move => move.unitCostCents === null) && movements.length > 0
        ? await tx.inventoryMovement.findMany({
            where: {
              storeId: order.storeId,
              type: InventoryMovementType.ISSUE,
              referenceType: InventoryReferenceType.ORDER,
              referenceId: order.id
            },
            select: {
              productId: true,
              variantId: true,
              quantity: true,
              unitCostCents: true,
              valueCents: true
            }
          })
        : []
    const cost = restockCost(movements, issued)
    if (!cost.ok) return failed(cost.reason)

    // Who owes the money back: the carrier's debt is cancelled when a guide that will never be remitted was sold cash on delivery; in
    // every other case it is the customer's advance, the refund the business owes until a person pays it out
    let settlement: ReturnSettlement = { kind: ReturnSettlementKind.ADVANCE }
    if (recognized && order.paymentMethod === (PaymentMethod.CASH_ON_DELIVERY as string)) {
      // The guide of a parcel that came back is RETURNED and its cash void: the latest guide of the way out, whatever its status
      const guide = await tx.shipment.findFirst({
        where: { orderId: order.id, storeId: order.storeId, kind: ShipmentKind.OUTBOUND },
        orderBy: { createdAt: 'desc' },
        select: { connectionId: true, codStatus: true }
      })
      if (guide !== null && guide.codStatus === (CodStatus.VOID as string)) {
        settlement = {
          kind: ReturnSettlementKind.CARRIER,
          carrierConnectionId: guide.connectionId
        }
      }
    }
    const accounts = await this.accountsOf(tx, input.organizationId)
    // Each return is judged on its own day against the delivery of the order, both in the time zone of the store: the units that come
    // back late in a second return lose the right even if the first one kept it
    const deliveredDay =
      order.deliveredAt === null ? null : dayInZone(order.deliveredAt, order.store.timezone)
    return {
      kind: 'entry',
      sourceDay: facts.sourceDay,
      type: JournalEntryType.SALE_RETURN,
      sourceType: facts.sourceType,
      key: facts.key,
      memo: facts.memo,
      result: returnLines({
        accounts,
        reversal,
        shipping: settlement.kind === ReturnSettlementKind.CARRIER ? shipping : null,
        settlement,
        restockCostCents: cost.costCents,
        costAgainst: recognized ? ReturnCostAgainst.COST_OF_GOODS_SOLD : ReturnCostAgainst.TRANSIT,
        vatRecoverable: returnKeepsVatRight(deliveredDay, facts.sourceDay),
        storeId: order.storeId
      })
    }
  }

  // E9: an adjustment, a count variance
  private async loadAdjustment(tx: PrismaTransaction, input: PostSourceInput): Promise<Candidate> {
    const movement = await tx.inventoryMovement.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        storeId: true,
        type: true,
        reason: true,
        quantity: true,
        unitCostCents: true,
        valueCents: true,
        createdAt: true,
        store: { select: { timezone: true } }
      }
    })
    if (movement === null) return NOTHING
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(movement.createdAt, movement.store.timezone),
      type: JournalEntryType.INVENTORY_ADJUSTMENT,
      sourceType: FinanceSourceType.INVENTORY_MOVEMENT,
      key: FinancePostingKey.MOVEMENT_ADJUST(input.sourceId),
      memo: FinanceAutoMemo.ADJUST,
      result: adjustmentLines({ accounts, movement, storeId: movement.storeId })
    }
  }

  // E9: the units of a transfer line that did not arrive and were written off when the transfer was closed. The value is the one the
  // dispatch took out of the source (its TRANSFER_OUT movement) less what came in at the same unit cost, read from the rows as they are
  private async loadTransferWriteOff(
    tx: PrismaTransaction,
    input: PostSourceInput
  ): Promise<Candidate> {
    const line = await tx.stockTransferLine.findFirst({
      where: {
        id: input.sourceId,
        shortageAction: TransferShortageAction.WRITE_OFF,
        store: { organizationId: input.organizationId },
        transfer: { organizationId: input.organizationId, status: TransferStatus.RECEIVED }
      },
      select: {
        id: true,
        storeId: true,
        transferId: true,
        productId: true,
        variantId: true,
        quantity: true,
        receivedQuantity: true,
        transfer: { select: { closedAt: true, fromWarehouseId: true, toWarehouseId: true } },
        store: { select: { timezone: true } }
      }
    })
    if (line === null || line.transfer.closedAt === null) return NOTHING
    if (line.transfer.closedAt < TRANSFER_WRITE_OFF_POSTING_START) return NOTHING
    const dispatch = await tx.inventoryMovement.findFirst({
      where: {
        storeId: line.storeId,
        type: InventoryMovementType.TRANSFER_OUT,
        referenceType: InventoryReferenceType.TRANSFER,
        referenceId: line.transferId,
        warehouseId: line.transfer.fromWarehouseId,
        productId: line.productId,
        variantId: line.variantId
      },
      orderBy: { createdAt: 'asc' },
      select: { unitCostCents: true, valueCents: true }
    })
    if (dispatch === null) return NOTHING
    // What the receipts put in the destination, as they recorded it: the loss is what the stock lost, to the cent
    const receipts = await tx.inventoryMovement.findMany({
      where: {
        storeId: line.storeId,
        type: InventoryMovementType.TRANSFER_IN,
        referenceType: InventoryReferenceType.TRANSFER,
        referenceId: line.transferId,
        warehouseId: line.transfer.toWarehouseId,
        productId: line.productId,
        variantId: line.variantId
      },
      select: { quantity: true, unitCostCents: true, valueCents: true }
    })
    const receivedValueCents = receipts.reduce(
      (total, receipt) =>
        total +
        (receipt.valueCents ?? BigInt(receipt.quantity) * BigInt(receipt.unitCostCents ?? 0)),
      0n
    )
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(line.transfer.closedAt, line.store.timezone),
      type: JournalEntryType.INVENTORY_ADJUSTMENT,
      sourceType: FinanceSourceType.TRANSFER_LINE,
      key: FinancePostingKey.TRANSFER_LINE_WRITE_OFF(line.id),
      memo: FinanceAutoMemo.TRANSFER_WRITE_OFF,
      result: transferWriteOffLines({
        accounts,
        row: {
          quantity: line.quantity,
          receivedQuantity: line.receivedQuantity,
          unitCostCents: dispatch.unitCostCents,
          valueCents: dispatch.valueCents,
          receivedValueCents
        },
        storeId: line.storeId
      })
    }
  }

  // The entry an event already left: the one under its key, or, for the voiding of a remittance (which reverses E5 under the
  // ledger's own key), the reversal of the entry of the confirmation
  private async entryUnderKey(
    tx: PrismaTransaction,
    input: PostSourceInput
  ): Promise<string | null> {
    if (input.kind === FinanceEventKind.REMITTANCE_VOID) {
      const confirmed = await this.entryOf(
        tx,
        input.organizationId,
        FinancePostingKey.REMITTANCE_CONFIRM(input.sourceId)
      )
      if (confirmed === null) return null
      const reversal = await tx.journalEntry.findFirst({
        where: { organizationId: input.organizationId, reversesEntryId: confirmed.id },
        select: { id: true }
      })
      return reversal?.id ?? null
    }
    if (input.kind === FinanceEventKind.GUIDE_PURCHASE_VOID) {
      const found = await this.purchaseOfVoid(tx, input)
      if (found === null) return null
      const original = await this.entryOf(
        tx,
        input.organizationId,
        FinancePostingKey.GUIDE_PURCHASE(found.purchase.id)
      )
      if (original === null) return null
      const reversal = await tx.journalEntry.findFirst({
        where: { organizationId: input.organizationId, reversesEntryId: original.id },
        select: { id: true }
      })
      return reversal?.id ?? null
    }
    const entry = await this.entryOf(tx, input.organizationId, keyOf(input))
    return entry?.id ?? null
  }

  private async entryOf(
    tx: PrismaTransaction,
    organizationId: string,
    idempotencyKey: string
  ): Promise<{ id: string; totalCents: number; entryDate: Date } | null> {
    return tx.journalEntry.findUnique({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey } },
      select: { id: true, totalCents: true, entryDate: true }
    })
  }

  // E4: what the carrier charges for a guide that was delivered (of the way out or of a return, Step 4B.6b-2). Posted gross, no input VAT
  // [ACCOUNTANT]. A guide the connection prepaid (its charge model, Step 4B.6b-4) took its cost out of the advance when it was made: the cost
  // is credited to the advance, not owed (HC-101), and only the commission is a payable
  private async loadCharges(tx: PrismaTransaction, input: PostSourceInput): Promise<Candidate> {
    const shipment = await tx.shipment.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        storeId: true,
        connectionId: true,
        kind: true,
        status: true,
        deliveredAt: true,
        ...chargeBasisSelect,
        store: { select: { timezone: true } }
      }
    })
    if (shipment === null || shipment.deliveredAt === null) return NOTHING
    // The guide of the way out and the guide of a return (the units come back by one): both are charged when they arrive. A return guide
    // collects no cash, so it has no commission. Its payer is stored from the side of the guide, not of the store (the sender of a return
    // is the customer): the store pays when the RECIPIENT of the guide pays, so the sides are swapped back before the rule is applied
    const charged: readonly string[] = [ShipmentKind.OUTBOUND, ShipmentKind.RETURN]
    if (
      !charged.includes(shipment.kind) ||
      shipment.status !== (ShipmentStatus.DELIVERED as string)
    ) {
      return NOTHING
    }
    const basis = chargeBasisOf(shipment)
    const amounts = chargeAmounts(
      shipment.kind === (ShipmentKind.RETURN as string)
        ? {
            ...basis,
            shippingPayer:
              shipment.shippingPayer === (ShippingPayer.SENDER as string)
                ? ShippingPayer.RECIPIENT
                : ShippingPayer.SENDER
          }
        : basis
    )
    if (amounts.freightCents + amounts.commissionCents === 0) return NOTHING
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(shipment.deliveredAt, shipment.store.timezone),
      type: JournalEntryType.SALE_SHIPMENT,
      sourceType: FinanceSourceType.SHIPMENT,
      key: FinancePostingKey.SHIPMENT_CHARGES(input.sourceId),
      memo: FinanceAutoMemo.CHARGES,
      result: chargeLines({
        accounts,
        carrierConnectionId: shipment.connectionId,
        amounts,
        storeId: shipment.storeId
      })
    }
  }

  // The account the money of a purchase of guides left: the one named when it was recorded, which must still be a cash, bank or wallet
  // account the books can post to; null reads the default bank role. A failure says which of the two went wrong.
  private async paidFromOf(
    tx: PrismaTransaction,
    organizationId: string,
    accountId: string | null
  ): Promise<{ kind: 'paid'; accountId: string | null } | Extract<Candidate, { kind: 'failed' }>> {
    if (accountId === null) return { kind: 'paid', accountId: null }
    const account = await tx.ledgerAccount.findFirst({
      where: { id: accountId, organizationId },
      select: { id: true, cashKind: true, active: true, isPostable: true }
    })
    if (account === null) return failed(FinancePostingFailureReason.ACCOUNT_NOT_POSTABLE)
    const problem = remittanceDestinationProblem(account)
    if (problem === RemittanceDestinationProblem.INACTIVE) {
      return failed(FinancePostingFailureReason.ACCOUNT_INACTIVE)
    }
    if (problem === RemittanceDestinationProblem.NOT_CASH) {
      return failed(FinancePostingFailureReason.ACCOUNT_NOT_POSTABLE)
    }
    return { kind: 'paid', accountId: account.id }
  }

  // E15: guides bought in advance by a prepaid connection. A purchase made while the connection did not prepay (`onAdvance` false) is
  // not the books' business here: it is in the opening balance, or in the entry the accountant makes when the model is switched on.
  private async loadGuidePurchase(
    tx: PrismaTransaction,
    input: PostSourceInput
  ): Promise<Candidate> {
    const purchase = await tx.carrierGuideMovement.findFirst({
      where: {
        id: input.sourceId,
        kind: GuideMovementKind.PURCHASE,
        store: { organizationId: input.organizationId }
      },
      select: {
        storeId: true,
        costCentsDelta: true,
        onAdvance: true,
        paidFromAccountId: true,
        occurredAt: true,
        store: { select: { timezone: true } }
      }
    })
    if (purchase === null || !purchase.onAdvance || purchase.costCentsDelta === 0) return NOTHING
    const paid = await this.paidFromOf(tx, input.organizationId, purchase.paidFromAccountId)
    if (paid.kind === 'failed') return paid
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(purchase.occurredAt, purchase.store.timezone),
      type: JournalEntryType.CARRIER_GUIDES,
      sourceType: FinanceSourceType.CARRIER_GUIDE_MOVEMENT,
      key: FinancePostingKey.GUIDE_PURCHASE(input.sourceId),
      memo: FinanceAutoMemo.GUIDE_PURCHASE,
      result: guidePurchaseLines({
        accounts,
        paidFromAccountId: paid.accountId,
        cents: purchase.costCentsDelta,
        storeId: purchase.storeId,
        reversal: false
      })
    }
  }

  // The purchase a void movement undoes, when the books carried it with something to undo: the purchase and the void both stand on the
  // prepaid connection (`onAdvance`) and the purchase cost money (a purchase of all gifts has no entry)
  private async purchaseOfVoid(tx: PrismaTransaction, input: PostSourceInput) {
    const voided = await tx.carrierGuideMovement.findFirst({
      where: {
        id: input.sourceId,
        kind: GuideMovementKind.VOID,
        store: { organizationId: input.organizationId }
      },
      select: {
        occurredAt: true,
        store: { select: { timezone: true } },
        voids: { select: { id: true, costCentsDelta: true, onAdvance: true, occurredAt: true } }
      }
    })
    const purchase = voided?.voids ?? null
    if (
      voided === null ||
      purchase === null ||
      !purchase.onAdvance ||
      purchase.costCentsDelta === 0
    ) {
      return null
    }
    return { voided, purchase }
  }

  // E16: the purchase was voided. Like E6 it is not a new entry built from rows: it reverses the one E15 wrote, line by line, so the money
  // goes back to the account it left even if the default bank was re-mapped or the account switched off since. It waits for the entry of the
  // purchase (a purchase before the books began has no entry to undo).
  private async reverseGuidePurchase(
    tx: PrismaTransaction,
    input: PostSourceInput,
    calendar: { accountingStartDate: string; lockedThrough: string | null },
    dryRun = false
  ): Promise<PostSourceResult> {
    const found = await this.purchaseOfVoid(tx, input)
    if (found === null) return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    const original = await this.entryOf(
      tx,
      input.organizationId,
      FinancePostingKey.GUIDE_PURCHASE(found.purchase.id)
    )
    if (original === null) {
      const day = dayInZone(found.purchase.occurredAt, found.voided.store.timezone)
      return day < calendar.accountingStartDate
        ? this.done(FinancePostingOutcome.NOTHING_TO_POST)
        : {
            outcome: FinancePostingOutcome.FAILED,
            entryId: null,
            reason: FinancePostingFailureReason.SOURCE_NOT_READY
          }
    }
    const date = automaticEntryDate(
      dayInZone(found.voided.occurredAt, found.voided.store.timezone),
      calendar
    )
    if (dryRun) return this.done(FinancePostingOutcome.PENDING)
    const reversed = await this.ledger.reverse(
      {
        organizationId: input.organizationId,
        entryId: original.id,
        memo: FinanceAutoMemo.GUIDE_PURCHASE_VOID,
        entryDate:
          date.post && date.entryDate >= dateToDay(original.entryDate) ? date.entryDate : null,
        createdBy: null
      },
      tx
    )
    return this.done(
      reversed.replayed ? FinancePostingOutcome.REPLAYED : FinancePostingOutcome.POSTED,
      reversed.id
    )
  }

  // E5: a remittance that was confirmed. The loader reads the lines as the confirmation settled them and, for each guide, what E4
  // posted for it: the payable the carrier settles by keeping its fee.
  private async loadRemittanceConfirm(
    tx: PrismaTransaction,
    input: PostSourceInput,
    accountingStartDate: string,
    recognizeSaleOn: string
  ): Promise<Candidate> {
    const remittance = await tx.codRemittance.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: {
        id: true,
        storeId: true,
        connectionId: true,
        status: true,
        confirmedAt: true,
        destinationAccountId: true,
        connection: { select: { remittanceDeductsFee: true } },
        store: { select: { timezone: true } }
      }
    })
    // A remittance that is not confirmed (a draft, or voided before its entry was posted) has nothing to post
    if (
      remittance === null ||
      remittance.confirmedAt === null ||
      remittance.status !== (RemittanceStatus.CONFIRMED as string)
    ) {
      return NOTHING
    }
    // The money went to the account the owner chose: it must still be one the books can post to, and a cash, bank or wallet account
    let destinationAccountId: string | null = null
    if (remittance.destinationAccountId !== null) {
      const account = await tx.ledgerAccount.findFirst({
        where: { id: remittance.destinationAccountId, organizationId: input.organizationId },
        select: { id: true, cashKind: true, active: true, isPostable: true }
      })
      const problem = account === null ? null : remittanceDestinationProblem(account)
      if (account === null || problem === RemittanceDestinationProblem.INACTIVE) {
        return failed(FinancePostingFailureReason.ACCOUNT_INACTIVE)
      }
      if (problem === RemittanceDestinationProblem.NOT_CASH) {
        return failed(FinancePostingFailureReason.ACCOUNT_NOT_POSTABLE)
      }
      destinationAccountId = account.id
    }
    const lines = await tx.codRemittanceLine.findMany({
      where: {
        remittanceId: remittance.id,
        storeId: remittance.storeId,
        excluded: false,
        shipmentId: { not: null },
        outcome: { in: [...SettlingOutcomes] }
      },
      orderBy: { position: 'asc' },
      select: {
        id: true,
        shipmentId: true,
        reportedCents: true,
        reportedFeeCents: true,
        surplusHold: { select: { surplusCents: true } },
        shipment: {
          select: {
            orderId: true,
            deliveredAt: true,
            ...chargeBasisSelect
          }
        }
      }
    })
    const shipmentIds = lines.flatMap(line => (line.shipmentId === null ? [] : [line.shipmentId]))
    // The cash clears the receivable that E3 put there: a remittance whose sale is not posted yet (or failed) waits, it never credits a
    // receivable that does not exist (QA HC-103). The failure row it leaves is the alarm, and the sale posting asks this one again.
    const awaitingSale = await this.ordersAwaitingSale(
      tx,
      input.organizationId,
      lines.flatMap(line =>
        line.shipment === null
          ? []
          : [
              {
                orderId: line.shipment.orderId,
                storeId: remittance.storeId,
                deliveredAt: line.shipment.deliveredAt,
                timezone: remittance.store.timezone
              }
            ]
      ),
      accountingStartDate,
      recognizeSaleOn
    )
    if (awaitingSale) return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    // What E4 posted for every guide and the lines of earlier confirmed remittances for them: one query each, not one per line (a
    // file can carry thousands of guides and this runs inside the transaction that holds the lock of the books)
    const chargedOf = await this.payablesOfCharges(
      tx,
      input.organizationId,
      shipmentIds.map(id => FinancePostingKey.SHIPMENT_CHARGES(id))
    )
    const earlier = await tx.codRemittanceLine.findMany({
      where: {
        storeId: remittance.storeId,
        shipmentId: { in: shipmentIds },
        excluded: false,
        outcome: { in: [...SettlingOutcomes] },
        remittance: {
          storeId: remittance.storeId,
          status: RemittanceStatus.CONFIRMED,
          OR: [
            { confirmedAt: { lt: remittance.confirmedAt } },
            { confirmedAt: remittance.confirmedAt, id: { lt: remittance.id } }
          ]
        }
      },
      // In the order the remittances were confirmed: what each one cleared depends on what the ones before it left
      orderBy: [{ remittance: { confirmedAt: 'asc' } }, { remittanceId: 'asc' }],
      select: {
        shipmentId: true,
        remittanceId: true,
        reportedCents: true,
        reportedFeeCents: true,
        surplusHold: { select: { surplusCents: true } },
        remittance: { select: { confirmedAt: true } },
        settlement: { select: { reportedCents: true, deductedCents: true, keptFee: true } }
      }
    })
    // What an earlier remittance of a guide cleared is its entry's figure: one that is not posted yet makes this wait, or this one would be settled as if it
    // were first and its figure written down as a fact (one confirmed before the books began has no entry and is never waited for)
    const needed = earlier
      .map(bookedOf)
      .filter(
        row =>
          row.remittance.confirmedAt !== null &&
          dayInZone(row.remittance.confirmedAt, remittance.store.timezone) >= accountingStartDate &&
          !lineSettlesNothing(row, remittance.connection.remittanceDeductsFee)
      )
    if (needed.length > 0) {
      const wanted = [
        ...new Set(needed.map(row => FinancePostingKey.REMITTANCE_CONFIRM(row.remittanceId)))
      ]
      const postedEarlier = await tx.journalEntry.count({
        where: { organizationId: input.organizationId, idempotencyKey: { in: wanted } }
      })
      if (postedEarlier < wanted.length) return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
    }
    // Each guide's earlier lines, grouped once: a file can carry thousands of guides and this runs under the lock of the books
    const earlierOf = new Map<string, PriorLine[]>()
    for (const row of earlier.map(bookedOf)) {
      if (row.shipmentId === null) continue
      const rows = earlierOf.get(row.shipmentId) ?? []
      rows.push({
        reportedCents: row.reportedCents,
        reportedFeeCents: row.reportedFeeCents,
        settlement: row.settlement
      })
      earlierOf.set(row.shipmentId, rows)
    }
    const deducts = remittance.connection.remittanceDeductsFee
    const settlements: RemittanceLineSettlement[] = []
    // What each line cleared, kept to be written with the entry (same transaction, same lock of the books): the figure the later ones read
    const facts: {
      lineId: string
      shipmentId: string
      settlement: RemittanceLineSettlement
      keptFee: boolean
    }[] = []
    for (const line of lines) {
      if (line.shipmentId === null || line.shipment === null) continue
      const estimate = this.estimateOf(
        chargedOf.get(FinancePostingKey.SHIPMENT_CHARGES(line.shipmentId)),
        accountingStartDate,
        line.shipment,
        remittance.store.timezone
      )
      if (estimate === null) return failed(FinancePostingFailureReason.SOURCE_NOT_READY)
      // An earlier confirmed remittance that kept a fee for the guide cleared its payable already (a guide settled again after a
      // difference); one whose file said the carrier kept nothing did not, and this one may. The same walk gives what they cleared of the
      // receivable, which is what is left for this one to be taken out of.
      const before = settledBefore(earlierOf.get(line.shipmentId) ?? [], {
        estimateCents: estimate,
        deductsFee: deducts,
        grossCents: line.shipment.codAmountCents
      })
      const settlement = settleRemittanceLine({
        // What is held is not cleared: the receivable stays open for it until the surplus is decided (the hold carries its own entry)
        reportedCents: line.reportedCents - heldOf(line),
        reportedFeeCents: line.reportedFeeCents,
        estimateCents: estimate,
        deductsFee: deducts,
        grossCents: line.shipment.codAmountCents,
        clearedBeforeCents: before.clearedCents,
        feeAlreadySettled: before.feeSettled
      })
      settlements.push(settlement)
      facts.push({
        lineId: line.id,
        shipmentId: line.shipmentId,
        settlement,
        keptFee: !before.feeSettled && keptAFee(line.reportedFeeCents, estimate, deducts)
      })
    }
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(remittance.confirmedAt, remittance.store.timezone),
      type: JournalEntryType.COD_REMITTANCE,
      sourceType: FinanceSourceType.REMITTANCE,
      key: FinancePostingKey.REMITTANCE_CONFIRM(remittance.id),
      memo: FinanceAutoMemo.REMITTANCE_CONFIRM,
      result: remittanceLines({
        accounts,
        destinationAccountId,
        carrierConnectionId: remittance.connectionId,
        storeId: remittance.storeId,
        lines: settlements
      }),
      afterPost: async (writer, entryId) => {
        if (facts.length === 0) return
        await writer.codRemittanceLineSettlement.createMany({
          data: facts.map(fact => ({
            organizationId: input.organizationId,
            storeId: remittance.storeId,
            remittanceId: remittance.id,
            lineId: fact.lineId,
            shipmentId: fact.shipmentId,
            entryId,
            reportedCents: fact.settlement.reportedCents,
            deductedCents: fact.settlement.deductedCents,
            clearedCents: fact.settlement.clearedCents,
            keptFee: fact.keptFee
          }))
        })
      }
    }
  }

  // E5b: the surplus of a line, decided by a person (the source is the line). Pending holds, and the ones the void of their remittance closed, post nothing.
  // The money went to the account of the remittance (or the default bank): the same destination its entry used, if it is still one the books can post to.
  private async loadSurplusDecision(
    tx: PrismaTransaction,
    input: PostSourceInput
  ): Promise<Candidate> {
    const hold = await tx.codSurplusHold.findFirst({
      where: { lineId: input.sourceId, organizationId: input.organizationId },
      select: {
        id: true,
        storeId: true,
        status: true,
        surplusCents: true,
        reasonCode: true,
        decidedAt: true,
        line: {
          select: {
            remittance: {
              select: {
                connectionId: true,
                destinationAccountId: true,
                store: { select: { timezone: true } }
              }
            }
          }
        }
      }
    })
    if (
      hold === null ||
      hold.decidedAt === null ||
      hold.status === (SurplusHoldStatus.PENDING as string) ||
      hold.reasonCode === (SurplusDecisionReason.REMITTANCE_VOIDED as string)
    ) {
      return NOTHING
    }
    const { remittance } = hold.line
    let destinationAccountId: string | null = null
    if (remittance.destinationAccountId !== null) {
      const account = await tx.ledgerAccount.findFirst({
        where: { id: remittance.destinationAccountId, organizationId: input.organizationId },
        select: { id: true, cashKind: true, active: true, isPostable: true }
      })
      const problem = account === null ? null : remittanceDestinationProblem(account)
      if (account === null || problem === RemittanceDestinationProblem.INACTIVE) {
        return failed(FinancePostingFailureReason.ACCOUNT_INACTIVE)
      }
      if (problem === RemittanceDestinationProblem.NOT_CASH) {
        return failed(FinancePostingFailureReason.ACCOUNT_NOT_POSTABLE)
      }
      destinationAccountId = account.id
    }
    const approved = hold.status === (SurplusHoldStatus.APPROVED as string)
    const accounts = await this.accountsOf(tx, input.organizationId)
    return {
      kind: 'entry',
      sourceDay: dayInZone(hold.decidedAt, remittance.store.timezone),
      type: JournalEntryType.COD_REMITTANCE,
      sourceType: FinanceSourceType.COD_SURPLUS_HOLD,
      key: FinancePostingKey.LINE_SURPLUS(input.sourceId),
      memo: approved ? FinanceAutoMemo.SURPLUS_APPROVED : FinanceAutoMemo.SURPLUS_REJECTED,
      result: surplusDecisionLines({
        accounts,
        destinationAccountId,
        carrierConnectionId: remittance.connectionId,
        storeId: hold.storeId,
        cents: hold.surplusCents,
        approved
      })
    }
  }

  // Whether any of the orders is a sale of the books that E3 has not posted yet. A sale recognized (on shipping or on delivery, as the
  // setting says) before the books began is in the opening balance and is never waited for; the day of the guide does not matter then.
  // One query for the orders and one for the entries, however many guides a remittance carries.
  private async ordersAwaitingSale(
    tx: PrismaTransaction,
    organizationId: string,
    guides: { orderId: string; storeId: string; deliveredAt: Date | null; timezone: string }[],
    accountingStartDate: string,
    recognizeSaleOn: string
  ): Promise<boolean> {
    if (guides.length === 0) return false
    const orders = await tx.order.findMany({
      where: {
        id: { in: [...new Set(guides.map(guide => guide.orderId))] },
        storeId: { in: [...new Set(guides.map(guide => guide.storeId))] }
      },
      select: { id: true, storeId: true, shippedAt: true, deliveredAt: true }
    })
    const orderOf = new Map(orders.map(order => [`${order.storeId}:${order.id}`, order]))
    const needed = new Set<string>()
    for (const guide of guides) {
      const order = orderOf.get(`${guide.storeId}:${guide.orderId}`)
      const recognizedAt =
        recognizeSaleOn === (SaleRecognition.SHIPPED as string)
          ? (order?.shippedAt ?? null)
          : (order?.deliveredAt ?? guide.deliveredAt)
      const day = recognizedAt === null ? null : dayInZone(recognizedAt, guide.timezone)
      if (day === null || day >= accountingStartDate) {
        needed.add(FinancePostingKey.ORDER_SALE(guide.orderId))
      }
    }
    if (needed.size === 0) return false
    const posted = await tx.journalEntry.count({
      where: { organizationId, idempotencyKey: { in: [...needed] } }
    })
    return posted < needed.size
  }

  // What E4 posted as payable to the carrier for each guide, by the key of its entry, in one query: the credits it made to the carrier's
  // account (the lines that name the carrier connection). It is NOT the total of the entry: a guide the advance paid for is credited to the
  // advance, and the carrier is owed only the rest (HC-101). An entry with no payable line is there with zero.
  private async payablesOfCharges(
    tx: PrismaTransaction,
    organizationId: string,
    keys: readonly string[]
  ): Promise<Map<string, number>> {
    const entries = await tx.journalEntry.findMany({
      where: { organizationId, idempotencyKey: { in: [...keys] } },
      select: {
        idempotencyKey: true,
        lines: {
          where: { partyType: PartyType.CARRIER_CONNECTION },
          select: { creditCents: true, debitCents: true }
        }
      }
    })
    return new Map(
      entries.map(entry => [
        entry.idempotencyKey,
        entry.lines.reduce((total, line) => total + line.creditCents - line.debitCents, 0)
      ])
    )
  }

  // What E4 posted as payable for a guide (`posted`, read in one query for the whole remittance). A guide delivered before the start of
  // the books has no E4 (its charges are in the opening balance), so the estimate is read from the guide; one delivered after it whose
  // E4 has not been posted yet makes the remittance wait: null. A guide with nothing to charge has an estimate of zero.
  private estimateOf(
    posted: number | undefined,
    accountingStartDate: string,
    shipment: ChargeBasisRow & { deliveredAt: Date | null },
    timeZone: string
  ): number | null {
    // What the books carry wins over what the guide says now (a commission edited since): the payable is the entry's
    if (posted !== undefined) return posted
    const amounts = chargeAmounts(chargeBasisOf(shipment))
    // What the advance paid is not owed to the carrier: the estimate is the payable E4 would have posted (HC-101)
    const wanted = amounts.freightCents + amounts.commissionCents - (amounts.advanceCents ?? 0)
    if (wanted === 0) return 0
    const deliveredDay =
      shipment.deliveredAt === null ? null : dayInZone(shipment.deliveredAt, timeZone)
    return deliveredDay !== null && deliveredDay < accountingStartDate ? wanted : null
  }

  // E6: the confirmed remittance was voided: the entry of E5 is reversed by a reversing entry of the system (the journal is never
  // edited). The reversal is dated the day it was voided, or the first day of the open period when that day is closed; never before
  // the entry it reverses.
  private async reverseRemittance(
    tx: PrismaTransaction,
    input: PostSourceInput,
    calendar: { accountingStartDate: string; lockedThrough: string | null },
    dryRun = false
  ): Promise<PostSourceResult> {
    const remittance = await tx.codRemittance.findFirst({
      where: { id: input.sourceId, store: { organizationId: input.organizationId } },
      select: { status: true, voidedAt: true, store: { select: { timezone: true } } }
    })
    if (
      remittance === null ||
      remittance.voidedAt === null ||
      remittance.status !== (RemittanceStatus.VOIDED as string)
    ) {
      return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    }
    const confirmed = await this.entryOf(
      tx,
      input.organizationId,
      FinancePostingKey.REMITTANCE_CONFIRM(input.sourceId)
    )
    // Voided before the confirmation was ever posted: there is nothing to undo, and the failure of that confirmation (a mapping, a guide
    // that waited) is no longer anyone's to fix: it is closed, so that it does not hold anything back for a remittance that posts nothing
    if (confirmed === null) {
      if (dryRun) return this.done(FinancePostingOutcome.NOTHING_TO_POST)
      await tx.financePostingFailure.updateMany({
        where: {
          organizationId: input.organizationId,
          sourceType: FinanceSourceType.REMITTANCE,
          sourceId: input.sourceId,
          eventKind: FinanceEventKind.REMITTANCE_CONFIRM,
          resolvedAt: null
        },
        data: { resolvedAt: new Date() }
      })
      return this.done(FinancePostingOutcome.NOTHING_TO_POST)
    }
    const voidDay = dayInZone(remittance.voidedAt, remittance.store.timezone)
    const date = automaticEntryDate(voidDay, calendar)
    const original = dateToDay(confirmed.entryDate)
    if (dryRun) return this.done(FinancePostingOutcome.PENDING)
    const reversed = await this.ledger.reverse(
      {
        organizationId: input.organizationId,
        entryId: confirmed.id,
        memo: FinanceAutoMemo.REMITTANCE_VOID,
        entryDate: date.post && date.entryDate >= original ? date.entryDate : null,
        createdBy: null
      },
      tx
    )
    return this.done(
      reversed.replayed ? FinancePostingOutcome.REPLAYED : FinancePostingOutcome.POSTED,
      reversed.id
    )
  }

  // The confirmed remittances that settled a guide and whose entry waited for its E4: asked again, each one under its own failure row
  private async repostRemittancesOf(input: PostSourceInput): Promise<void> {
    let lines: { remittanceId: string }[]
    try {
      lines = await this.jobContext.inOrganizationOrRequest(input.organizationId, () =>
        this.prisma.client.codRemittanceLine.findMany({
          where: {
            // E4 is the source of a guide, E3 the one of an order: the remittances of the guides of that order
            ...(input.kind === FinanceEventKind.SALE
              ? { shipment: { orderId: input.sourceId } }
              : { shipmentId: input.sourceId }),
            remittance: {
              status: RemittanceStatus.CONFIRMED,
              store: { organizationId: input.organizationId }
            }
          },
          select: { remittanceId: true }
        })
      )
    } catch (error) {
      // The entry that asked is committed and stays the answer of its job: the sweep asks the waiting remittances again
      this.logger.warn(
        { sourceId: input.sourceId, errorName: errorName(error) },
        'the remittances that waited for a posting could not be listed'
      )
      return
    }
    for (const remittanceId of new Set(lines.map(line => line.remittanceId))) {
      try {
        await this.post({
          organizationId: input.organizationId,
          sourceType: FinanceSourceType.REMITTANCE,
          sourceId: remittanceId,
          kind: FinanceEventKind.REMITTANCE_CONFIRM
        })
      } catch (error) {
        // E4 is committed and stays the answer of this job: the remittance has its own job and its own failure row
        this.logger.warn(
          { remittanceId, errorName: errorName(error) },
          'a remittance that waited for a carrier charge could not be posted'
        )
      }
    }
  }

  // ------------------------------------------------------------------------------------------------------------------------
  // The failure of a source: one row per (source, event), counted, and an event only when a person has something new to read

  private async recordFailure(
    tx: PrismaTransaction,
    input: PostSourceInput,
    reason: FinancePostingFailureReason
  ): Promise<void> {
    const where = {
      organizationId_sourceType_sourceId_eventKind: {
        organizationId: input.organizationId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventKind: input.kind
      }
    }
    const before = await tx.financePostingFailure.findUnique({
      where,
      select: { reason: true, resolvedAt: true, attempts: true, dismissedAt: true }
    })
    // A person decided to leave this one as it is (a refunded payment): the job that runs again, the sweep or a lost job never reopen it
    if (before?.dismissedAt != null) return
    const row = await tx.financePostingFailure.upsert({
      where,
      create: {
        organizationId: input.organizationId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventKind: input.kind,
        reason
      },
      // A failure that comes back after it was closed is a new trouble with its own date ("post again" dates the event by it)
      update: {
        reason,
        resolvedAt: null,
        attempts: { increment: 1 },
        ...(before?.resolvedAt == null ? {} : { createdAt: new Date() })
      },
      select: { attempts: true }
    })
    this.logger.warn({ ...input, reason, attempts: row.attempts }, 'an automatic entry failed')
    // New, reopened or with another reason: the same failure again is not news
    // (a source that is only waiting, like a sale not yet paid, is on the list but is not an alarm)
    const alarm = reason !== FinancePostingFailureReason.SOURCE_NOT_READY
    if (
      alarm &&
      (before === null || before.resolvedAt !== null || before.reason !== (reason as string))
    ) {
      this.events.publish(tx, Events.FINANCE_POSTING_FAILED, {
        organizationId: input.organizationId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventKind: input.kind,
        reason,
        attempts: row.attempts
      })
    }
  }

  private async resolveFailure(tx: PrismaTransaction, input: PostSourceInput): Promise<void> {
    await tx.financePostingFailure.updateMany({
      where: {
        organizationId: input.organizationId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventKind: input.kind,
        resolvedAt: null
      },
      data: { resolvedAt: new Date() }
    })
  }
}
