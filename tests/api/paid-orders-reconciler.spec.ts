import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'

import { JobContext } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  BooksFindingKind,
  FinancePostingKey,
  OrderStatus,
  PaymentMethod,
  PaymentStatus
} from '@platform/core/domain'

import {
  keyAround,
  PaidOrdersReconciler
} from '../../apps/worker/src/finance/paid-orders-reconciler.service'
import { createFinanceFixture, createOrder, postTestEntry, type FinanceFixture } from '../builders'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { createGuardedWorkerPrisma } from '../helpers/worker-db'

// The read-only check of the orders paid in full with no `paid_at` and no entry of the advance (4B.8b-2c PR3): it counts, sets a gauge, and
// never writes to the books or to the orders. The counts are read as `examined` (the candidates) and `withoutEntry` (of those, the ones with no
// entry), so a filter that is lost shows in `examined`.
describe('The check of the paid orders with no entry of the advance', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let books: FinanceFixture
  let storeId: string
  let organizationId: string
  const gauge: { labels: Record<string, string>; value: number }[] = []
  const warn = jest.fn()
  const error = jest.fn()
  const logger = { setContext: () => undefined, warn, error } as unknown as PinoLogger
  const reconciler = () =>
    new PaidOrdersReconciler(
      createGuardedWorkerPrisma(),
      new JobContext(createGuardedWorkerPrisma()),
      {
        set: (labels: Record<string, string>, value: number) => gauge.push({ labels, value })
      } as never,
      logger
    )

  beforeEach(() => {
    gauge.length = 0
    warn.mockClear()
    error.mockClear()
  })

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    storeId = ctx.storeB.id
    organizationId = ctx.orgB.id
    books = await createFinanceFixture(owner, organizationId)
    // The suites of tests/api run in series: the organization must start with no candidate of another test
    const stale = await owner.order.count({
      where: { store: { organizationId }, paymentStatus: PaymentStatus.COMPLETED, paidAt: null }
    })
    if (stale !== 0)
      throw new Error(`the organization of the test holds ${stale} paid orders with no paid_at`)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const paid = (input: { method?: string; status?: string; paidAt?: Date | null }) =>
    createOrder(owner, {
      storeId,
      status: input.status ?? OrderStatus.CONFIRMED,
      paymentMethod: input.method ?? PaymentMethod.CASH,
      paymentStatus: PaymentStatus.COMPLETED
    }).then(async order => {
      if (input.paidAt !== undefined && input.paidAt !== null) {
        await owner.order.update({ where: { id: order.id }, data: { paidAt: input.paidAt } })
      }
      return order
    })
  const advance = (orderId: string) =>
    postTestEntry(owner, {
      organizationId,
      periodId: books.periodId,
      idempotencyKey: FinancePostingKey.ORDER_PAYMENT(orderId),
      lines: [
        { accountId: books.accounts.liability, debitCents: 1999 },
        { accountId: books.accounts.revenue, creditCents: 1999 }
      ]
    })

  it('counts the paid orders with no date and no entry, and leaves out what the sweep or the carrier already covers', async () => {
    const missing = await paid({})
    const booked = await paid({})
    await advance(booked.id)
    // Not candidates: a date of payment (the sweep reads it), cash on delivery (the remittance brings it in), a cancelled order
    await paid({ paidAt: new Date() })
    await paid({ method: PaymentMethod.CASH_ON_DELIVERY })
    await paid({ status: OrderStatus.CANCELLED })
    // Not paid in full
    await createOrder(owner, { storeId, paymentStatus: PaymentStatus.PENDING })

    const report = await reconciler().reconcile(organizationId)

    expect(report).toEqual({ examined: 2, withoutEntry: 1 })
    // One warning, with the counts and no order id
    expect(warn).toHaveBeenCalledTimes(1)
    expect(gauge.at(-1)).toEqual({
      labels: { organization_id: organizationId, kind: BooksFindingKind.PAID_ORDER_WITHOUT_ENTRY },
      value: 1
    })
    // Read only: nothing was dated and no entry was made
    expect((await owner.order.findUniqueOrThrow({ where: { id: missing.id } })).paidAt).toBeNull()
    expect(
      await owner.journalEntry.count({
        where: { organizationId, idempotencyKey: FinancePostingKey.ORDER_PAYMENT(missing.id) }
      })
    ).toBe(0)
  })

  it('does not count an order of another organization, and counts it in its own', async () => {
    const before = await reconciler().reconcile(organizationId)
    const own = await reconciler().reconcile(ctx.orgA.id)
    await createOrder(owner, {
      storeId: ctx.storeA.id,
      paymentMethod: PaymentMethod.CASH,
      paymentStatus: PaymentStatus.COMPLETED
    })
    expect(await reconciler().reconcile(organizationId)).toEqual(before)
    const after = await reconciler().reconcile(ctx.orgA.id)
    expect(after).toEqual({ examined: own.examined + 1, withoutEntry: own.withoutEntry + 1 })
  })

  it('refuses a key that does not wrap the id exactly once, and reads the one of the system', () => {
    expect(keyAround(FinancePostingKey.ORDER_PAYMENT)).toEqual(['order:', ':payment'])
    expect(() => keyAround(id => `order:${id}:${id}`)).toThrow('wrap its id once')
    expect(() => keyAround(() => 'order:fixed')).toThrow('wrap its id once')
  })

  it('warns about nothing and sets the gauge to zero when every candidate has its entry', async () => {
    const before = await reconciler().reconcile(organizationId)
    expect(before.withoutEntry).toBeGreaterThan(0)
    const orders = await owner.order.findMany({
      where: {
        store: { organizationId },
        paymentStatus: PaymentStatus.COMPLETED,
        paidAt: null,
        paymentMethod: { not: PaymentMethod.CASH_ON_DELIVERY },
        status: { not: OrderStatus.CANCELLED }
      },
      select: { id: true }
    })
    for (const order of orders) {
      const has = await owner.journalEntry.count({
        where: { organizationId, idempotencyKey: FinancePostingKey.ORDER_PAYMENT(order.id) }
      })
      if (has === 0) await advance(order.id)
    }
    warn.mockClear()

    const report = await reconciler().reconcile(organizationId)

    expect(report.withoutEntry).toBe(0)
    expect(gauge.at(-1)?.value).toBe(0)
    expect(warn).not.toHaveBeenCalled()
  })

  it('rejects, logs the check and leaves the gauge alone when the read fails', async () => {
    const broken = new PaidOrdersReconciler(
      createGuardedWorkerPrisma(),
      {
        inOrganization: () => Promise.reject(new Error('the read blinked'))
      } as unknown as JobContext,
      {
        set: (labels: Record<string, string>, value: number) => gauge.push({ labels, value })
      } as never,
      logger
    )

    await expect(broken.reconcile(organizationId)).rejects.toThrow('the read blinked')

    expect(gauge).toEqual([])
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        kind: BooksFindingKind.PAID_ORDER_WITHOUT_ENTRY
      }),
      'the check of the paid orders could not be read'
    )
  })
})
