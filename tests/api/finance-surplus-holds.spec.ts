import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  AccountRole,
  CodStatus,
  EntryOrigin,
  FinanceCountryCodes,
  FinanceEventKind,
  FinancePostingKey,
  FinancePostingOutcome,
  FinanceSourceType,
  JournalEntryType,
  PartyType,
  RemittanceLineOutcome,
  RemittanceStatus,
  ShipmentStatus,
  ShippingPayer
} from '@platform/core/domain'
import { FinancePostingService } from '@platform/core/finance-ledger'

import { createShipment } from '../builders'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const CREATED = 201

const TODAY = new Date().toISOString().slice(0, 10)
const NOON = (day: string): Date => new Date(`${day}T18:00:00Z`)

type Line = [code: string, debit: number, credit: number]

// E5b (TDD_18 §4.2, Step 4B.8b-2c PR5): the surplus a remittance reported over what a guide was expected to bring is held OUT of the entry of the remittance and
// enters the books only when a person approves it (income) or rejects it (owed back). Amounts are exact: a guide of $25.15 collected, expected $21.02.
describe('The surplus of a remittance (Step 4B.8b-2c PR5)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let posting: FinancePostingService
  const codeOf: Record<string, Record<string, string>> = {}

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    posting = app.get(FinancePostingService)
    for (const [user, store] of [
      [ctx.adminA, ctx.storeA],
      [ctx.adminB, ctx.storeB]
    ] as const) {
      const setup = await api(app, user, store)
        .post(ApiRoutes.finance.setup)
        .send({ countryCode: FinanceCountryCodes.EL_SALVADOR, accountingStartDate: '2020-01-01' })
      expect(setup.status).toBe(CREATED)
    }
    for (const organizationId of [ctx.orgA.id, ctx.orgB.id]) {
      const rows = await owner.accountRoleMapping.findMany({
        where: { organizationId },
        include: { account: { select: { code: true } } }
      })
      codeOf[organizationId] = Object.fromEntries(rows.map(row => [row.role, row.account.code]))
    }
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const code = (role: AccountRole, organizationId = ctx.orgA.id): string =>
    codeOf[organizationId]?.[role] ?? ''

  // A delivered guide of the store with its connection: $25.15 collected, the cost the carrier reported $3.00, commission 4.5 %
  async function delivered(
    input: {
      payer?: ShippingPayer
      status?: ShipmentStatus
      deductsFee?: boolean
      day?: string
      commissionBps?: number | null
      cost?: number
      cod?: number
      // The sale of the order is in the books (E3 must post it before a remittance clears its receivable); by default it is in
      // the opening balance, as a guide of an order sold before the books began
      saleInBooks?: boolean
    } = {}
  ) {
    const built = await createShipment(owner, {
      storeId: ctx.storeA.id,
      status: input.status ?? ShipmentStatus.DELIVERED,
      shippingPayer: input.payer ?? ShippingPayer.SENDER,
      codAmountCents: input.cod ?? 2515,
      codStatus: CodStatus.PENDING_REMITTANCE,
      codExpectedCents: 2102,
      carrierCostCents: input.cost ?? 300,
      ...(input.commissionBps === null ? {} : { commissionBps: input.commissionBps ?? 450 }),
      deliveredAt: NOON(input.day ?? TODAY)
    })
    await owner.carrierConnection.update({
      where: { id: built.connectionId },
      data: { remittanceDeductsFee: input.deductsFee ?? true }
    })
    if (input.saleInBooks !== true) {
      await owner.order.update({
        where: { id: built.orderId },
        data: { shippedAt: NOON('2019-06-01'), deliveredAt: NOON('2019-06-01') }
      })
    }
    return built
  }

  // A confirmed remittance of a connection with one settled line per guide (what the confirmation of 4.15 leaves)
  async function confirmed(
    connectionId: string,
    lines: { shipmentId: string; reported: number; fee?: number | null }[],
    extra: { destinationAccountId?: string; confirmedAt?: Date } = {}
  ) {
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    const remittance = await owner.codRemittance.create({
      data: {
        storeId: ctx.storeA.id,
        connectionId,
        status: RemittanceStatus.CONFIRMED,
        createdBy: author.userId,
        confirmedAt: extra.confirmedAt ?? new Date(),
        confirmedBy: author.userId,
        ...(extra.destinationAccountId === undefined
          ? {}
          : { destinationAccountId: extra.destinationAccountId })
      },
      select: { id: true }
    })
    let position = 0
    for (const line of lines) {
      position += 1
      await owner.codRemittanceLine.create({
        data: {
          storeId: ctx.storeA.id,
          remittanceId: remittance.id,
          position,
          shipmentId: line.shipmentId,
          guideNumber: `G-${position}-${remittance.id.slice(0, 6)}`,
          reportedCents: line.reported,
          reportedFeeCents: line.fee ?? null,
          expectedCents: 2102,
          outcome: RemittanceLineOutcome.MATCHED
        }
      })
    }
    return remittance.id
  }

  const post = (
    sourceType: FinanceSourceType,
    sourceId: string,
    kind: FinanceEventKind,
    organizationId = ctx.orgA.id
  ) => posting.post({ organizationId, sourceType, sourceId, kind })

  async function entryOf(key: string, organizationId = ctx.orgA.id) {
    return owner.journalEntry.findUnique({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
      include: { lines: { include: { account: { select: { code: true } } } } }
    })
  }
  const linesOf = (entry: NonNullable<Awaited<ReturnType<typeof entryOf>>>): Line[] =>
    entry.lines
      .map((line): Line => [line.account.code, line.debitCents, line.creditCents])
      .sort((x, y) => x[0].localeCompare(y[0]) || x[1] - y[1] || x[2] - y[2])
  const sorted = (lines: Line[]): Line[] =>
    [...lines].sort((x, y) => x[0].localeCompare(y[0]) || x[1] - y[1] || x[2] - y[2])

  // The one decision that exists, as the owner of the database would make it (the service calls the same function)
  const decide = async (
    holdId: string,
    decision: 'approved' | 'rejected',
    reason: string
  ): Promise<string> => {
    const rows = await owner.$queryRaw<{ result: string }[]>`
      SELECT decide_cod_surplus_hold(${holdId}, ${ctx.storeA.id}, ${decision}, 'tester', ${reason}) AS result`
    return rows[0]?.result ?? ''
  }

  // A delivered guide with a confirmed remittance whose line reported `reported` ($21.02 is expected) and the hold of the surplus over it
  async function surplusOf(reported: number, extra: { destinationAccountId?: string } = {}) {
    const shipment = await delivered()
    await post(FinanceSourceType.SHIPMENT, shipment.id, FinanceEventKind.CHARGES)
    const remittanceId = await confirmed(
      shipment.connectionId,
      [{ shipmentId: shipment.id, reported }],
      extra
    )
    const line = await owner.codRemittanceLine.findFirstOrThrow({ where: { remittanceId } })
    const hold = await owner.codSurplusHold.create({
      data: {
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        remittanceId,
        lineId: line.id,
        shipmentId: shipment.id,
        surplusCents: reported - 2102,
        capCents: 0
      }
    })
    return { shipment, remittanceId, line, hold }
  }
  const postSurplus = (lineId: string) =>
    post(FinanceSourceType.COD_SURPLUS_HOLD, lineId, FinanceEventKind.SURPLUS_DECISION)

  it('keeps the surplus out of the entry of the remittance: it clears the receivable and takes the cash for what was expected only', async () => {
    const { remittanceId } = await surplusOf(2600)
    const result = await post(
      FinanceSourceType.REMITTANCE,
      remittanceId,
      FinanceEventKind.REMITTANCE_CONFIRM
    )
    expect(result.outcome).toBe(FinancePostingOutcome.POSTED)
    const entry = await entryOf(FinancePostingKey.REMITTANCE_CONFIRM(remittanceId))
    expect(linesOf(entry as NonNullable<typeof entry>)).toEqual(
      sorted([
        [code(AccountRole.BANK_DEFAULT), 2102, 0],
        [code(AccountRole.PAYABLE_CARRIERS), 413, 0],
        [code(AccountRole.RECEIVABLE_CARRIERS), 0, 2515]
      ])
    )
  })

  it('a surplus nobody decided posts nothing', async () => {
    const { line } = await surplusOf(2600)
    expect((await postSurplus(line.id)).outcome).toBe(FinancePostingOutcome.NOTHING_TO_POST)
    expect(await entryOf(FinancePostingKey.LINE_SURPLUS(line.id))).toBeNull()
  })

  it('an APPROVED surplus brings the cash in as a gain of the cash on delivery, once', async () => {
    const { line, hold } = await surplusOf(2600)
    expect(await decide(hold.id, 'approved', 'carrier_confirmed')).toBe('approved')
    const result = await postSurplus(line.id)
    expect(result.outcome).toBe(FinancePostingOutcome.POSTED)
    const entry = await entryOf(FinancePostingKey.LINE_SURPLUS(line.id))
    expect(entry).toMatchObject({
      type: JournalEntryType.COD_REMITTANCE,
      origin: EntryOrigin.SYSTEM,
      sourceType: FinanceSourceType.COD_SURPLUS_HOLD,
      sourceId: line.id,
      totalCents: 498
    })
    expect(linesOf(entry as NonNullable<typeof entry>)).toEqual(
      sorted([
        [code(AccountRole.BANK_DEFAULT), 498, 0],
        [code(AccountRole.COD_DIFFERENCES), 0, 498]
      ])
    )
    expect((await postSurplus(line.id)).outcome).toBe(FinancePostingOutcome.REPLAYED)
    expect(
      await owner.journalEntry.count({
        where: { idempotencyKey: FinancePostingKey.LINE_SURPLUS(line.id) }
      })
    ).toBe(1)
  })

  it('a REJECTED surplus is owed back to the carrier', async () => {
    const { line, hold, shipment } = await surplusOf(2600)
    expect(await decide(hold.id, 'rejected', 'carrier_error')).toBe('rejected')
    expect((await postSurplus(line.id)).outcome).toBe(FinancePostingOutcome.POSTED)
    const entry = await entryOf(FinancePostingKey.LINE_SURPLUS(line.id))
    expect(linesOf(entry as NonNullable<typeof entry>)).toEqual(
      sorted([
        [code(AccountRole.BANK_DEFAULT), 498, 0],
        [code(AccountRole.PAYABLE_CARRIERS), 0, 498]
      ])
    )
    const owed = entry?.lines.find(line => line.account.code === code(AccountRole.PAYABLE_CARRIERS))
    expect(owed).toMatchObject({
      partyType: PartyType.CARRIER_CONNECTION,
      partyId: shipment.connectionId
    })
  })

  it('a surplus closed by the void of its remittance posts nothing', async () => {
    const { line, hold, remittanceId } = await surplusOf(2600)
    await owner.codRemittance.update({
      where: { id: remittanceId },
      data: { status: RemittanceStatus.VOIDED, voidedAt: new Date(), voidedBy: 'tester' }
    })
    expect(await decide(hold.id, 'rejected', 'remittance_voided')).toBe('rejected')
    expect((await postSurplus(line.id)).outcome).toBe(FinancePostingOutcome.NOTHING_TO_POST)
  })

  it('puts the surplus in the account the remittance chose', async () => {
    const cash = await owner.ledgerAccount.findFirstOrThrow({
      where: {
        organizationId: ctx.orgA.id,
        cashKind: { not: null },
        isPostable: true,
        active: true,
        NOT: { code: code(AccountRole.BANK_DEFAULT) }
      },
      orderBy: { code: 'desc' }
    })
    const { line, hold } = await surplusOf(2600, { destinationAccountId: cash.id })
    await decide(hold.id, 'approved', 'customer_overpaid')
    await postSurplus(line.id)
    const entry = await entryOf(FinancePostingKey.LINE_SURPLUS(line.id))
    expect(entry?.lines.find(row => row.debitCents === 498)?.account.code).toBe(cash.code)
  })

  it('a decision is final: the second one, in any direction, finds it decided', async () => {
    const { hold } = await surplusOf(2600)
    expect(await decide(hold.id, 'approved', 'carrier_confirmed')).toBe('approved')
    expect(await decide(hold.id, 'rejected', 'carrier_error')).toBe('already_decided')
    expect(await decide(hold.id, 'approved', 'carrier_confirmed')).toBe('already_decided')
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'approved'
    )
  })

  it('refuses to decide the surplus of a voided remittance: only the reason of the void closes it', async () => {
    const { hold, remittanceId } = await surplusOf(2600)
    const author = await owner.membership.findFirstOrThrow({
      where: { storeId: ctx.storeA.id },
      select: { userId: true }
    })
    await owner.codRemittance.update({
      where: { id: remittanceId },
      data: { status: RemittanceStatus.VOIDED, voidedAt: new Date(), voidedBy: author.userId }
    })
    expect(await decide(hold.id, 'approved', 'carrier_confirmed')).toBe('remittance_voided')
    expect(await decide(hold.id, 'rejected', 'carrier_error')).toBe('remittance_voided')
    expect(await decide(hold.id, 'rejected', 'remittance_voided')).toBe('rejected')
  })

  it('a decision is for the store of the hold: another store finds nothing', async () => {
    const { hold } = await surplusOf(2600)
    const rows = await owner.$queryRaw<{ result: string }[]>`
      SELECT decide_cod_surplus_hold(${hold.id}, ${ctx.storeB.id}, 'approved', 'tester', 'carrier_confirmed') AS result`
    expect(rows[0]?.result).toBe('not_found')
    expect((await owner.codSurplusHold.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe(
      'pending'
    )
  })
})
