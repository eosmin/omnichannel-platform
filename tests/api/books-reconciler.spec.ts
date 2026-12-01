import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'

import { JobContext } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  AccountRole,
  BooksFindingKind,
  CodStatus,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  PartyType,
  ReconciliationMatchStatus,
  RemittanceStatus,
  SaleRecognition
} from '@platform/core/domain'

import { BooksReconciler } from '../../apps/worker/src/finance/books-reconciler.service'
import {
  createCarrierConnection,
  createFinanceFixture,
  createOrder,
  createShipment,
  day,
  postTestEntry,
  simpleEntry,
  type FinanceFixture
} from '../builders'
import { createRemittance } from '../builders/remittance'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { unopenableSealed } from '../helpers/sealed-fixture'
import { createGuardedWorkerPrisma } from '../helpers/worker-db'

// The read-only checks of the books (4B.8b-2c PR4, TDD_18 §5.1): they count and set a gauge, and never write to the books.
describe('The read-only checks of the books', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let books: FinanceFixture
  let storeId: string
  let organizationId: string
  const gauge: { labels: Record<string, string>; value: number }[] = []
  let removed: Record<string, string>[] = []
  const logger = {
    setContext: () => undefined,
    info: () => undefined,
    debug: () => undefined,
    warn: () => undefined,
    error: () => undefined
  } as unknown as PinoLogger
  const reconcilerWith = (prisma: ReturnType<typeof createGuardedWorkerPrisma>) =>
    new BooksReconciler(
      prisma,
      new JobContext(createGuardedWorkerPrisma()),
      {
        set: (labels: Record<string, string>, value: number) => gauge.push({ labels, value }),
        remove: (labels: Record<string, string>) => removed.push(labels)
      } as never,
      { set: () => undefined } as never,
      logger
    )
  const reconciler = () => reconcilerWith(createGuardedWorkerPrisma())
  const lastOf = (kind: BooksFindingKind): number | undefined =>
    [...gauge].reverse().find(row => row.labels.kind === kind)?.value

  beforeEach(() => {
    removed = []
  })

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    storeId = ctx.storeB.id
    organizationId = ctx.orgB.id
    books = await createFinanceFixture(owner, organizationId)
    await owner.accountRoleMapping.create({
      data: {
        organizationId,
        role: AccountRole.RECEIVABLE_CARRIERS,
        accountId: books.accounts.liability
      }
    })
    // An account of ANOTHER role that also names a carrier on its lines (the differences of the cash on delivery, the payable of a guide)
    await owner.accountRoleMapping.create({
      data: {
        organizationId,
        role: AccountRole.COD_DIFFERENCES,
        accountId: books.accounts.expense
      }
    })
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const receivable = (connectionId: string, cents: number) =>
    postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: `books-reconciler:${randomUUID()}`,
      lines: [
        {
          accountId: books.accounts.liability,
          debitCents: cents,
          partyType: PartyType.CARRIER_CONNECTION,
          partyId: connectionId
        },
        { accountId: books.accounts.revenue, creditCents: cents }
      ]
    })

  it('names the carrier whose receivable is not what its open guides add up to, and only that one', async () => {
    const agreeing = await createCarrierConnection(owner, { storeId, prefix: 'AGR1' })
    const differing = await createCarrierConnection(owner, { storeId, prefix: 'DIF1' })
    for (const [connection, expected] of [
      [agreeing, 2500],
      [differing, 4000]
    ] as const) {
      await createShipment(owner, {
        storeId,
        connectionId: connection.id,
        codAmountCents: expected,
        codStatus: CodStatus.PENDING_REMITTANCE,
        codExpectedCents: expected
      })
    }
    // The books know 25.00 of the first (agrees) and 43.00 of the second (guides say 40.00)
    await receivable(agreeing.id, 2500)
    await receivable(differing.id, 4300)
    const report = await reconciler().reconcile(organizationId)
    expect(report.carrierReceivable).toEqual([{ connectionId: differing.id, differenceCents: 300 }])
    expect(lastOf(BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE)).toBe(1)
    // An organization that is compared keeps its series: nothing is removed
    expect(removed).toEqual([])
  })

  // The guide side is the GROSS the guide collects (`cod_amount_cents`), not what it is expected to remit net of the carrier's fee
  // (`cod_expected_cents`): E3 debits the gross and a remittance clears the gross (what it reported and what it kept)
  it('compares on the gross of the guide, with a partial confirmed remittance taken out of it', async () => {
    const whole = await createCarrierConnection(owner, { storeId, prefix: 'GRS1' })
    const partial = await createCarrierConnection(owner, { storeId, prefix: 'GRS2' })
    for (const connection of [whole, partial]) {
      await createShipment(owner, {
        storeId,
        connectionId: connection.id,
        codAmountCents: 3000,
        codStatus: CodStatus.PENDING_REMITTANCE,
        // Net of the 3.00 the carrier keeps: the books never owe the carrier this figure
        codExpectedCents: 2700
      })
    }
    // The first owes the whole 30.00; the second had 10.00 cleared by a confirmed remittance, so 20.00
    await receivable(whole.id, 3000)
    await receivable(partial.id, 2000)
    const guide = await owner.shipment.findFirstOrThrow({
      where: { connectionId: partial.id },
      select: { id: true }
    })
    const remittance = await createRemittance(owner, {
      storeId,
      connectionId: partial.id,
      withLine: true
    })
    await owner.codRemittance.update({
      where: { id: remittance.id },
      data: {
        status: RemittanceStatus.CONFIRMED,
        confirmedAt: new Date(),
        confirmedBy: 'books-reconciler-suite'
      }
    })
    const posted = await postTestEntry(
      owner,
      simpleEntry(books, 1000, { idempotencyKey: `books-reconciler:${randomUUID()}` })
    )
    // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
    await owner.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.codRemittanceLineSettlement.create({
        data: {
          organizationId,
          storeId,
          remittanceId: remittance.id,
          lineId: remittance.lineId ?? '',
          shipmentId: guide.id,
          entryId: posted.id,
          reportedCents: 1000,
          deductedCents: 0,
          clearedCents: 1000,
          keptFee: false
        }
      })
    })
    const report = await reconciler().reconcile(organizationId)
    const named = report.carrierReceivable.map(row => row.connectionId)
    expect(named).not.toContain(whole.id)
    expect(named).not.toContain(partial.id)
  })

  it('does not read a settlement of another store than its confirmed remittance', async () => {
    const connection = await createCarrierConnection(owner, { storeId, prefix: 'STR1' })
    const guide = await createShipment(owner, {
      storeId,
      connectionId: connection.id,
      codAmountCents: 3000,
      codStatus: CodStatus.PENDING_REMITTANCE,
      codExpectedCents: 3000
    })
    const remittance = await createRemittance(owner, {
      storeId,
      connectionId: connection.id,
      withLine: true
    })
    await owner.codRemittance.update({
      where: { id: remittance.id },
      data: {
        status: RemittanceStatus.CONFIRMED,
        confirmedAt: new Date(),
        confirmedBy: 'books-reconciler-suite'
      }
    })
    const posted = await postTestEntry(
      owner,
      simpleEntry(books, 1000, { idempotencyKey: `books-reconciler:${randomUUID()}` })
    )
    // The books say 20.00 (30.00 less a clearing of 10.00)
    await receivable(connection.id, 2000)
    // The row names another store than its remittance (the table has no composite key to it, so the database lets it be): the check does not
    // take it out of the guide, and the carrier shows as a difference
    // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
    await owner.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.codRemittanceLineSettlement.create({
        data: {
          organizationId,
          storeId: ctx.storeA.id,
          remittanceId: remittance.id,
          lineId: remittance.lineId ?? '',
          shipmentId: guide.id,
          entryId: posted.id,
          reportedCents: 1000,
          deductedCents: 0,
          clearedCents: 1000,
          keptFee: false
        }
      })
    })
    const report = await reconciler().reconcile(organizationId)
    expect(report.carrierReceivable).toContainEqual({
      connectionId: connection.id,
      differenceCents: -1000
    })
  })

  it('keeps the series of the gauge when a read fails, and says so', async () => {
    // The check of the carriers cannot read: the gauge keeps the last value it had (a series is removed only for an organization that is not compared)
    const broken = {
      client: {
        financeSettings: { findUnique: () => Promise.reject(new Error('the read blinked')) }
      }
    } as unknown as ReturnType<typeof createGuardedWorkerPrisma>
    await expect(reconcilerWith(broken).reconcile(organizationId)).rejects.toThrow()
    expect(removed).toEqual([])
  })

  it('reads the net of the receivable account and nothing from a line of another account that names the same carrier', async () => {
    const connection = await createCarrierConnection(owner, { storeId, prefix: 'NET1' })
    await createShipment(owner, {
      storeId,
      connectionId: connection.id,
      codAmountCents: 3000,
      codStatus: CodStatus.PENDING_REMITTANCE,
      codExpectedCents: 3000
    })
    // The sale debits 50.00 and a remittance (E5) credits 20.00: the books owe 30.00, the guide too. Reading only the debits says 50.00
    await receivable(connection.id, 5000)
    await postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: `books-reconciler:${randomUUID()}`,
      lines: [
        {
          accountId: books.accounts.liability,
          creditCents: 2000,
          partyType: PartyType.CARRIER_CONNECTION,
          partyId: connection.id
        },
        { accountId: books.accounts.cash, debitCents: 2000 }
      ]
    })
    // A line of an account of ANOTHER role that names the same carrier is not the receivable
    await postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: `books-reconciler:${randomUUID()}`,
      lines: [
        {
          accountId: books.accounts.expense,
          debitCents: 700,
          partyType: PartyType.CARRIER_CONNECTION,
          partyId: connection.id
        },
        { accountId: books.accounts.cash, creditCents: 700 }
      ]
    })
    const report = await reconciler().reconcile(organizationId)
    expect(report.carrierReceivable.map(row => row.connectionId)).not.toContain(connection.id)
  })

  it('does not compare the carriers of an organization that recognizes the sale when it ships', async () => {
    const connection = await createCarrierConnection(owner, { storeId, prefix: 'SHP1' })
    // In transit: the books already owe nothing of it to the guides' side, and the receivable exists since the sale shipped
    await createShipment(owner, {
      storeId,
      connectionId: connection.id,
      codAmountCents: 1200,
      codStatus: CodStatus.NOT_DELIVERED
    })
    await receivable(connection.id, 1200)
    const before = gauge.length
    await owner.financeSettings.update({
      where: { organizationId },
      data: { recognizeSaleOn: SaleRecognition.SHIPPED }
    })
    try {
      const report = await reconciler().reconcile(organizationId)
      expect(report.carrierReceivable).toEqual([])
      // It says nothing about the kind instead of a number that means nothing, and the series it had before goes away
      expect(removed).toContainEqual({
        organization_id: organizationId,
        kind: BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE
      })
      expect(
        gauge
          .slice(before)
          .some(row => row.labels.kind === BooksFindingKind.CARRIER_RECEIVABLE_DIFFERENCE)
      ).toBe(false)
    } finally {
      await owner.financeSettings.update({
        where: { organizationId },
        data: { recognizeSaleOn: SaleRecognition.DELIVERED }
      })
    }
    // Back to delivered, the guide in transit is not open and the books hold its receivable: that is a difference again
    const again = await reconciler().reconcile(organizationId)
    expect(again.carrierReceivable.map(row => row.connectionId)).toContain(connection.id)
  })

  // The posting of a remittance reads only the CONFIRMED ones before it: a voided one gave the receivable back, so what it cleared is not
  // taken out of what the guide still owes. The row of the settlement stays (append-only), and the check must not read it.
  it('takes out of an open guide what a confirmed remittance cleared and not what a voided one did', async () => {
    const settle = async (connectionId: string, status: RemittanceStatus) => {
      const guide = await createShipment(owner, {
        storeId,
        connectionId,
        codAmountCents: 3000,
        codStatus: CodStatus.PENDING_REMITTANCE,
        codExpectedCents: 3000
      })
      const remittance = await createRemittance(owner, {
        storeId,
        connectionId,
        withLine: true
      })
      await owner.codRemittance.update({
        where: { id: remittance.id },
        data:
          status === RemittanceStatus.CONFIRMED
            ? { status, confirmedAt: new Date(), confirmedBy: 'books-reconciler-suite' }
            : {
                status,
                confirmedAt: new Date(),
                confirmedBy: 'books-reconciler-suite',
                voidedAt: new Date(),
                voidedBy: 'books-reconciler-suite',
                voidReason: 'books-reconciler-suite'
              }
      })
      // Any entry of the books of the organization stands for the one of the confirmation (the ids are not bound with the triggers off)
      const posted = await postTestEntry(
        owner,
        simpleEntry(books, 1000, { idempotencyKey: `books-reconciler:${randomUUID()}` })
      )
      // The row is born with its entry in the same transaction and the database binds its ids: the suite writes it as the owner with the
      // triggers off for this transaction only (session_replication_role), never on a shared table outside it
      // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
      await owner.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`
        await tx.codRemittanceLineSettlement.create({
          data: {
            organizationId,
            storeId,
            remittanceId: remittance.id,
            lineId: remittance.lineId ?? '',
            shipmentId: guide.id,
            entryId: posted.id,
            reportedCents: 1000,
            deductedCents: 0,
            clearedCents: 1000,
            keptFee: false
          }
        })
      })
    }
    const confirmed = await createCarrierConnection(owner, { storeId, prefix: 'CNF1' })
    const voided = await createCarrierConnection(owner, { storeId, prefix: 'VOD1' })
    await settle(confirmed.id, RemittanceStatus.CONFIRMED)
    await settle(voided.id, RemittanceStatus.VOIDED)
    // Books: the confirmed carrier owes 30.00 less the 10.00 its remittance cleared (20.00); the voided one still owes the 30.00 (the clearing
    // was given back). Each agrees with its guide only if the check reads the confirmed remittances alone
    await receivable(confirmed.id, 2000)
    await receivable(voided.id, 3000)
    const report = await reconciler().reconcile(organizationId)
    const named = report.carrierReceivable.map(row => row.connectionId)
    expect(named).not.toContain(confirmed.id)
    expect(named).not.toContain(voided.id)
  })

  it('does not count a guide that is not delivered, remitted or written off as open, and writes nothing to the books', async () => {
    const connection = await createCarrierConnection(owner, { storeId, prefix: 'CLS1' })
    for (const status of [CodStatus.REMITTED, CodStatus.WRITTEN_OFF, CodStatus.NOT_DELIVERED]) {
      await createShipment(owner, {
        storeId,
        connectionId: connection.id,
        codAmountCents: 900,
        codStatus: status,
        codExpectedCents: 900
      })
    }
    const entries = await owner.journalEntry.count({ where: { organizationId } })
    const report = await reconciler().reconcile(organizationId)
    // The books hold nothing of this carrier and no guide of it is open: no difference
    expect(report.carrierReceivable.map(row => row.connectionId)).not.toContain(connection.id)
    expect(await owner.journalEntry.count({ where: { organizationId } })).toBe(entries)
  })

  it('counts the lines of a statement nobody confirmed, and a confirmed match takes its line out', async () => {
    const mediaId = randomUUID()
    await owner.media.create({
      data: {
        id: mediaId,
        storeId,
        purpose: 'finance_document',
        key: `${prefix}/bank-statement/${mediaId}`,
        filename: 'statement.csv',
        contentType: 'text/csv',
        fileSize: 10,
        status: 'clean'
      }
    })
    const imported = await owner.bankStatementImport.create({
      data: {
        organizationId,
        accountId: books.accounts.cash,
        mediaId,
        lineCount: 2,
        newLineCount: 2,
        firstDay: day('2026-11-10'),
        lastDay: day('2026-11-10'),
        createdBy: 'books-reconciler-suite'
      },
      select: { id: true }
    })
    const lines = await Promise.all(
      [1, 2].map(lineNo =>
        owner.bankStatementLine.create({
          data: {
            organizationId,
            importId: imported.id,
            accountId: books.accounts.cash,
            lineNo,
            postedOn: day('2026-11-10'),
            amountCents: -500 * lineNo,
            lineHash: randomUUID().replaceAll('-', '').padEnd(64, '0')
          },
          select: { id: true }
        })
      )
    )
    const first = await reconciler().reconcile(organizationId)
    expect(first.counts[BooksFindingKind.CASH_UNRECONCILED_LINES]).toBe(2)
    const entry = await postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: `books-reconciler:${randomUUID()}`,
      lines: [
        { accountId: books.accounts.expense, debitCents: 500 },
        { accountId: books.accounts.cash, creditCents: 500 }
      ]
    })
    const cashLine = entry.lines.find(line => line.accountId === books.accounts.cash)
    await owner.reconciliationMatch.create({
      data: {
        organizationId,
        statementLineId: lines[0]?.id ?? '',
        journalLineId: cashLine?.id ?? '',
        status: ReconciliationMatchStatus.CONFIRMED,
        decidedBy: 'books-reconciler-suite'
      }
    })
    // The second line (10.00 out) has its own movement in the books: a decision binds equal amounts
    const secondEntry = await postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: `books-reconciler:${randomUUID()}`,
      lines: [
        { accountId: books.accounts.expense, debitCents: 1000 },
        { accountId: books.accounts.cash, creditCents: 1000 }
      ]
    })
    const secondCashLine = secondEntry.lines.find(line => line.accountId === books.accounts.cash)
    // A match a person rejected, or one that was undone, does not take its line out of the count: only a confirmed one does. A decision is
    // born confirmed or rejected; undoing is the one change it takes
    await owner.reconciliationMatch.create({
      data: {
        organizationId,
        statementLineId: lines[1]?.id ?? '',
        journalLineId: secondCashLine?.id ?? '',
        status: ReconciliationMatchStatus.REJECTED,
        decidedBy: 'books-reconciler-suite'
      }
    })
    const taken = await owner.reconciliationMatch.create({
      data: {
        organizationId,
        statementLineId: lines[1]?.id ?? '',
        journalLineId: secondCashLine?.id ?? '',
        status: ReconciliationMatchStatus.CONFIRMED,
        decidedBy: 'books-reconciler-suite'
      },
      select: { id: true }
    })
    await owner.reconciliationMatch.update({
      where: { id: taken.id },
      data: {
        status: ReconciliationMatchStatus.UNDONE,
        undoneBy: 'books-reconciler-suite',
        undoneAt: new Date()
      }
    })
    const second = await reconciler().reconcile(organizationId)
    expect(second.counts[BooksFindingKind.CASH_UNRECONCILED_LINES]).toBe(1)
    expect(lastOf(BooksFindingKind.CASH_UNRECONCILED_LINES)).toBe(1)
  })

  describe('the fiscal documents', () => {
    const document = async (
      orderId: string,
      status: FiscalDocumentStatus,
      kind: FiscalDocumentKind,
      parentDocumentId?: string
    ) =>
      owner.fiscalDocument.create({
        data: {
          organizationId,
          storeId,
          orderId,
          kind,
          ...(parentDocumentId === undefined ? {} : { parentDocumentId }),
          sequenceNumber: 1_700_000_000 + Math.floor(Math.random() * 90_000_000),
          documentType: 'pending',
          status,
          ...(status === FiscalDocumentStatus.VOIDED
            ? { voidedAt: new Date(), voidReason: 'wrong data' }
            : {}),
          providerId: 'books-reconciler-suite',
          environment: 'sandbox',
          issuerSnapshot: {},
          linesSnapshot: { lines: [] },
          receiverEncrypted: unopenableSealed('x'),
          totalCents: 1,
          taxCents: 0
        },
        select: { id: true }
      })

    it('counts the queued and the rejected ones, each in its own count', async () => {
      const before = await reconciler().reconcile(organizationId)
      // A sale document is one per order (a second is a replacement), so each status is of its own order
      for (const status of [
        FiscalDocumentStatus.QUEUED,
        FiscalDocumentStatus.REJECTED,
        FiscalDocumentStatus.ACCEPTED
      ]) {
        const sale = await createOrder(owner, { storeId })
        await document(sale.id, status, FiscalDocumentKind.SALE)
      }
      const after = await reconciler().reconcile(organizationId)
      expect(
        after.counts[BooksFindingKind.FISCAL_DOCUMENTS_QUEUED] -
          before.counts[BooksFindingKind.FISCAL_DOCUMENTS_QUEUED]
      ).toBe(1)
      expect(
        after.counts[BooksFindingKind.FISCAL_DOCUMENTS_REJECTED] -
          before.counts[BooksFindingKind.FISCAL_DOCUMENTS_REJECTED]
      ).toBe(1)
    })

    it('finds a credit note of a whole order that has no return, and not a voided one nor one of an order with a return', async () => {
      const before = await reconciler().reconcile(organizationId)
      // A credit note names the sale document it cancels
      const noteOf = async (status: FiscalDocumentStatus, withReturn: boolean) => {
        const order = await createOrder(owner, { storeId })
        const sale = await document(
          order.id,
          FiscalDocumentStatus.ACCEPTED,
          FiscalDocumentKind.SALE
        )
        if (withReturn) {
          await owner.orderReturn.create({
            data: {
              storeId,
              orderId: order.id,
              type: 'refund',
              reason: 'defective',
              shippingPayer: 'sender',
              createdBy: 'books-reconciler-suite'
            }
          })
        }
        await document(order.id, status, FiscalDocumentKind.CREDIT_NOTE, sale.id)
      }
      await noteOf(FiscalDocumentStatus.ACCEPTED, false)
      await noteOf(FiscalDocumentStatus.VOIDED, false)
      await noteOf(FiscalDocumentStatus.ACCEPTED, true)
      const after = await reconciler().reconcile(organizationId)
      expect(
        after.counts[BooksFindingKind.CREDIT_NOTE_WITHOUT_RETURN] -
          before.counts[BooksFindingKind.CREDIT_NOTE_WITHOUT_RETURN]
      ).toBe(1)
    })
  })

  it('keeps the other organization out of the counts', async () => {
    const other = await reconciler().reconcile(ctx.orgA.id)
    expect(other.carrierReceivable).toEqual([])
    expect(other.counts[BooksFindingKind.CASH_UNRECONCILED_LINES]).toBe(0)
  })
})
