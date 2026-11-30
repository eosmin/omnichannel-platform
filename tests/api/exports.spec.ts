import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import { EventEmitter2 } from '@nestjs/event-emitter'
import type { Counter } from '@prometheus-io/client'
import type { PinoLogger } from 'nestjs-pino'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { type Permission, Permissions, RoleNames } from '@platform/core/auth'
import { DataRetentionPolicies } from '@platform/core/compliance'
import { JobContext, PrismaService } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  AuthorType,
  BulkActions,
  BulkLimits,
  ChannelIds,
  MembershipStatus,
  MessageType,
  OrderStatus,
  PaymentMethod,
  PluginInstallationStatus
} from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import { Events } from '@platform/core/events'
import {
  CsvFormatId,
  currentCsvFormatVersion,
  ExportDiscardStages,
  ExportLimits
} from '@platform/core/exports'
import {
  ExportFormats,
  ExportStatus,
  ExportTypes,
  JobNames,
  QueueNames
} from '@platform/core/queues'
import { StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'
import { PluginScopes } from '@platform/plugins/sdk'

import { ExportsService } from '../../apps/api/src/modules/exports'
import { pluginUserId } from '../../apps/api/src/modules/tenancy/actor'
import { AnalyticsExportWriter } from '../../apps/worker/src/exports/analytics/analytics-export.writer'
import { CsvExportWriter } from '../../apps/worker/src/exports/csv-export-writer'
import { ExpiredExportsCleaner } from '../../apps/worker/src/exports/expired-exports-cleaner.service'
import { ExportGenerator } from '../../apps/worker/src/exports/export-generator.service'
import { currentPermissionsOfRequester } from '../../apps/worker/src/exports/export-requester-access'
import { ZipExportWriter } from '../../apps/worker/src/exports/zip-export-writer'
import {
  createConversationOf,
  createCustomer,
  createMessage,
  createRole,
  createTag,
  ensurePluginInstallation
} from '../builders'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { createActor, seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { type Actor, api } from '../helpers/http'
import { queueOf } from '../helpers/queue'
import { inStoreContext } from '../helpers/tenant-context'
import { createWorkerPrisma } from '../helpers/worker-db'
import { workerServices } from '../helpers/worker-services'

interface ErrorBody {
  error: { code: string }
}
interface ExportBody {
  id: string
  type: string
  status: string
  filename: string | null
  rowCount: number | null
  formatId: string | null
  formatVersion: number | null
  progress: number | null
}
interface PageBody {
  data: ExportBody[]
  hasMore: boolean
  nextCursor: string | null
}
interface DownloadBody {
  url: string
  filename: string
}

const ACCEPTED = 202
const OK = 200
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409
const GONE = 410
const TOO_MANY = 429
const BOM = '﻿'
const MAX_FILE = 5_000_000

// The exports center and the two CSV exports, from the request to the signed download: the api makes
// the row, the generator of the worker (run here by hand, as the worker would) makes the file.
describe('Exports', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let storage: StorageService
  // The database the generator reads from: the worker's, where the grouped read is counted
  let workerPrisma: PrismaService
  let generator: ExportGenerator
  let cleaner: ExpiredExportsCleaner
  const keys: string[] = []
  const subjectMissingInc = jest.fn()
  const discardFailedInc = jest.fn()

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    const prisma = createWorkerPrisma()
    workerPrisma = prisma
    storage = app.get(StorageService, { strict: false })
    const { events, audit } = await workerServices(app, prisma)
    const logger = {
      setContext: jest.fn(),
      error: jest.fn(),
      warn: jest.fn()
    } as unknown as PinoLogger
    const subjectMissing = { inc: subjectMissingInc } as unknown as Counter<string>
    const discardFailed = { inc: discardFailedInc } as unknown as Counter<string>
    generator = new ExportGenerator(
      prisma,
      new CsvExportWriter(storage),
      new ZipExportWriter(storage, logger),
      new AnalyticsExportWriter(
        prisma,
        storage,
        new CsvExportWriter(storage),
        new JobContext(prisma)
      ),
      storage,
      audit,
      events,
      logger,
      new JobContext(prisma),
      subjectMissing,
      discardFailed
    )
    cleaner = new ExpiredExportsCleaner(
      prisma,
      new JobContext(prisma),
      storage,
      events,
      logger,
      discardFailed
    )
  })
  afterAll(async () => {
    for (const key of keys) await storage.delete(key)
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  // Each case counts the exports it makes: the limit of active ones is per store
  afterEach(async () => {
    await owner.export.updateMany({
      where: { storeId: { in: [ctx.storeA.id, ctx.storeB.id] }, status: ExportStatus.PENDING },
      data: { status: ExportStatus.FAILED }
    })
  })

  const asAdmin = () => api(app, ctx.adminA, ctx.storeA)

  async function request(path: string): Promise<ExportBody> {
    const response = await asAdmin().get(path)
    expect(response.status).toBe(ACCEPTED)
    return response.body as ExportBody
  }

  async function made(exportId: string): Promise<string> {
    await generator.generate(ctx.storeA.id, exportId, false)
    const row = await owner.export.findUniqueOrThrow({ where: { id: exportId } })
    expect(row.status).toBe(ExportStatus.READY)
    const key = row.key ?? ''
    keys.push(key)
    const body = await storage.read(key, MAX_FILE)
    return body?.toString('utf8') ?? ''
  }

  describe('the customers file', () => {
    it('asks for the permission, queues the job and answers with the export', async () => {
      const denied = await api(app, ctx.agentA, ctx.storeA).get(ApiRoutes.customers.export)
      expect(denied.status).toBe(FORBIDDEN)

      const view = await request(ApiRoutes.customers.export)

      expect(view).toMatchObject({ type: ExportTypes.CUSTOMERS, status: ExportStatus.PENDING })
      const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(row.storeId).toBe(ctx.storeA.id)
      expect(row.requestedBy).toBe(ctx.adminA.id)
      expect(row.expiresAt.getTime()).toBeGreaterThan(
        Date.now() + (DataRetentionPolicies.EXPORTS.defaultDays - 1) * 86_400_000
      )
      expect(queueOf(app, QueueNames.EXPORTS).jobs).toContainEqual({
        name: JobNames.GENERATE_EXPORT,
        data: { exportId: view.id, storeId: ctx.storeA.id },
        opts: { jobId: `${JobNames.GENERATE_EXPORT}-${view.id}` }
      })
    })

    it('writes the columns, defuses a formula in a name, and leaves out other stores and absorbed customers', async () => {
      const mine = await createCustomer(owner, { storeId: ctx.storeA.id, name: '=HYPERLINK("x")' })
      const plain = await createCustomer(owner, { storeId: ctx.storeA.id, name: 'Ana, "la" Gómez' })
      const foreign = await createCustomer(owner, { storeId: ctx.storeB.id, name: 'Foreign' })
      const absorbed = await createCustomer(owner, { storeId: ctx.storeA.id, name: 'Absorbed' })
      await owner.customer.update({ where: { id: absorbed.id }, data: { mergedIntoId: plain.id } })
      const tag = await createTag(owner, { storeId: ctx.storeA.id, name: `${prefix}-vip` })
      await owner.customer.update({
        where: { id: plain.id },
        data: { tags: { connect: { id: tag.id } }, isCaution: true, cautionReason: 'chargeback' }
      })
      await owner.address.create({
        data: { customerId: plain.id, line1: 'Calle 1', city: 'San Salvador', isDefault: true }
      })
      await owner.customerNote.create({
        data: { customerId: plain.id, authorId: ctx.adminA.id, content: 'private note text' }
      })

      const view = await request(ApiRoutes.customers.export)
      const file = await made(view.id)

      expect(file.startsWith(BOM + 'id,name,email,phone')).toBe(true)
      expect(file).toContain(`'=HYPERLINK(""x"")`)
      expect(file).toContain('"Ana, ""la"" Gómez"')
      expect(file).toContain(`${prefix}-vip`)
      expect(file).toContain('San Salvador')
      expect(file).toContain('chargeback')
      expect(file).toContain(mine.id)
      expect(file).not.toContain(foreign.id)
      expect(file).not.toContain(absorbed.id)
      // The text of a note is internal: only how many there are leaves
      expect(file).not.toContain('private note text')
      expect(file.endsWith('\r\n')).toBe(true)
    })

    it('fills the order columns with the figures of the orders the store took on, in cents', async () => {
      const buyer = await createCustomer(owner, { storeId: ctx.storeA.id, name: 'Buyer Orders' })
      const idle = await createCustomer(owner, { storeId: ctx.storeA.id, name: 'Idle Orders' })
      // A customer of a store that changed its currency: counted orders in two of them
      const mixed = await createCustomer(owner, { storeId: ctx.storeA.id, name: 'Mixed Orders' })
      const make = (
        status: OrderStatus,
        totalCents: number,
        createdAt: string,
        customerId = buyer.id,
        currency = 'USD'
      ) =>
        owner.order.create({
          data: {
            storeId: ctx.storeA.id,
            customerId,
            currency,
            orderNumber: `${prefix}-${randomUUID().slice(0, 8)}`,
            status,
            subtotalCents: totalCents,
            totalCents,
            paymentMethod: PaymentMethod.CASH_ON_DELIVERY,
            createdBy: ctx.adminA.id,
            createdAt: new Date(createdAt)
          }
        })
      await make(OrderStatus.CONFIRMED, 1000, '2026-01-01T10:00:00.000Z')
      await make(OrderStatus.DELIVERED, 2501, '2026-01-03T10:00:00.000Z')
      // Not counted: not taken on yet, cancelled, returned
      await make(OrderStatus.PENDING_CONFIRMATION, 7000, '2026-01-04T10:00:00.000Z')
      await make(OrderStatus.CANCELLED, 9000, '2026-01-05T10:00:00.000Z')
      await make(OrderStatus.RETURNED, 500, '2026-01-06T10:00:00.000Z')
      await make(OrderStatus.CONFIRMED, 1000, '2026-02-01T10:00:00.000Z', mixed.id)
      await make(OrderStatus.DELIVERED, 3000, '2026-02-03T10:00:00.000Z', mixed.id)
      await make(OrderStatus.DELIVERED, 500, '2026-02-02T10:00:00.000Z', mixed.id, 'EUR')
      // Inside a job context the reads go through the client of its transaction: the spy is put on that one, in each context
      let groupByCalls = 0
      const realOpen = workerPrisma.tenantTransaction.bind(workerPrisma)
      const opened = jest
        .spyOn(workerPrisma, 'tenantTransaction')
        .mockImplementation((...args: Parameters<typeof realOpen>) => {
          const [context, work, options] = args
          return realOpen(
            context,
            async () => {
              const spy = jest.spyOn(workerPrisma.client.order, 'groupBy')
              try {
                return await work()
              } finally {
                groupByCalls += spy.mock.calls.length
                spy.mockRestore()
              }
            },
            options
          )
        })

      const view = await request(ApiRoutes.customers.export)
      const file = await made(view.id)

      const orderCells = (id: string) =>
        (file.split('\r\n').find(line => line.startsWith(id)) ?? '').split(',').slice(-6)
      // orders, total_spent, average_order (1750.5 rounds to 1751), first_order_at, last_order_at, totals_by_currency
      expect(orderCells(buyer.id)).toEqual([
        '2',
        '3501',
        '1751',
        '2026-01-01T10:00:00.000Z',
        '2026-01-03T10:00:00.000Z',
        'USD 3501'
      ])
      expect(orderCells(idle.id)).toEqual(['0', '0', '', '', '', ''])
      // Two currencies: the plain columns stay empty (no sum across currencies), each currency apart, the dates over all
      expect(orderCells(mixed.id)).toEqual([
        '3',
        '',
        '',
        '2026-02-01T10:00:00.000Z',
        '2026-02-03T10:00:00.000Z',
        'EUR 500 | USD 4000'
      ])
      // One grouped read for the page, not one per customer
      expect(groupByCalls).toBe(1)
      opened.mockRestore()
    })

    it('keeps the search text of the list, and audits the file with its row count', async () => {
      const wanted = await createCustomer(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-needle`
      })
      await createCustomer(owner, { storeId: ctx.storeA.id, name: `${prefix}-other` })

      const view = await request(`${ApiRoutes.customers.export}?q=needle`)
      const file = await made(view.id)

      expect(file).toContain(wanted.id)
      expect(file).not.toContain(`${prefix}-other`)
      const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(row.rowCount).toBe(file.split('\r\n').filter(Boolean).length - 1)
      // The worker keeps the version of the columns it wrote with the file, and the export tells it (the download is a signed URL: no header)
      expect(row.formatVersion).toBe(currentCsvFormatVersion(CsvFormatId.EXPORT_CUSTOMERS))
      const told = await asAdmin().get(ApiRoutes.exports.byId(view.id))
      expect(told.body).toMatchObject({
        formatId: CsvFormatId.EXPORT_CUSTOMERS,
        formatVersion: currentCsvFormatVersion(CsvFormatId.EXPORT_CUSTOMERS)
      })
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.CUSTOMER_EXPORTED,
        resourceId: view.id
      })
      expect(entry?.userId).toBe(ctx.adminA.id)
      expect(entry?.storeId).toBe(ctx.storeA.id)
      // The text typed to search is never copied into the (immutable) audit entry: only that there was one
      expect(entry?.metadata).toMatchObject({ rowCount: row.rowCount, filters: { hasText: true } })
      expect(JSON.stringify(entry?.metadata)).not.toContain('needle')
    })

    it('refuses a filter it does not know', async () => {
      const response = await asAdmin().get(`${ApiRoutes.customers.export}?role=admin`)
      expect(response.status).toBe(400)
    })

    it('makes the file once when the job arrives twice', async () => {
      const view = await request(ApiRoutes.customers.export)
      await made(view.id)
      const before = await owner.export.findUniqueOrThrow({ where: { id: view.id } })

      await generator.generate(ctx.storeA.id, view.id, false)

      const after = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(after.completedAt).toEqual(before.completedAt)
    })

    it('counts a job whose export is not a row of its own store, and leaves the row as it is', async () => {
      const row = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: ctx.adminA.id,
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          filters: {},
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })
      subjectMissingInc.mockClear()

      await generator.generate(ctx.storeB.id, row.id, false)

      expect(subjectMissingInc).toHaveBeenCalledWith({ job: JobNames.GENERATE_EXPORT })
      const after = await owner.export.findUniqueOrThrow({ where: { id: row.id } })
      expect(after.status).toBe(ExportStatus.PENDING)
      await owner.export.update({ where: { id: row.id }, data: { status: ExportStatus.FAILED } })
    })

    it('fails for good a row whose filters do not fit, and says which code', async () => {
      const row = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: ctx.adminA.id,
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          filters: { q: 5 },
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })

      await expect(generator.generate(ctx.storeA.id, row.id, false)).rejects.toThrow('does not fit')

      const after = await owner.export.findUniqueOrThrow({ where: { id: row.id } })
      expect(after).toMatchObject({ status: ExportStatus.FAILED, error: ErrorCodes.EXPORT_FAILED })
    })
  })

  describe('the orders file', () => {
    async function makeOrder(
      storeId: string,
      customerId: string,
      data: {
        number?: string
        status?: OrderStatus
        totalCents?: number
        createdAt?: string
        scheduledDeliveryDate?: string
        internalNotes?: string
        packingNotes?: string
        customerNotes?: string
        paymentReference?: string
      } = {}
    ) {
      const totalCents = data.totalCents ?? 1000
      return owner.order.create({
        data: {
          storeId,
          customerId,
          orderNumber: data.number ?? `${prefix}-${randomUUID().slice(0, 8)}`,
          status: data.status ?? OrderStatus.CONFIRMED,
          subtotalCents: totalCents,
          totalCents,
          paymentMethod: PaymentMethod.CASH,
          createdBy: ctx.adminA.id,
          ...(data.createdAt === undefined ? {} : { createdAt: new Date(data.createdAt) }),
          ...(data.scheduledDeliveryDate === undefined
            ? {}
            : { scheduledDeliveryDate: new Date(`${data.scheduledDeliveryDate}T00:00:00Z`) }),
          internalNotes: data.internalNotes,
          packingNotes: data.packingNotes,
          customerNotes: data.customerNotes,
          paymentReference: data.paymentReference
        }
      })
    }

    const lines = (file: string) => file.split('\r\n').filter(line => line !== '')

    it('needs orders:view and orders:export together, and queues the job with the filters of the list resolved', async () => {
      expect((await api(app, ctx.agentA, ctx.storeA).get(ApiRoutes.orders.export)).status).toBe(
        FORBIDDEN
      )
      const exportOnly = await createRole(owner, {
        storeId: ctx.storeA.id,
        permissions: [Permissions.ORDERS_EXPORT]
      })
      const member = await createActor(owner, app, {
        prefix,
        name: 'orders-export-only',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: exportOnly.id
      })
      expect((await api(app, member, ctx.storeA).get(ApiRoutes.orders.export)).status).toBe(
        FORBIDDEN
      )

      await owner.store.update({
        where: { id: ctx.storeA.id },
        data: { timezone: 'America/El_Salvador' }
      })
      const view = await request(
        `${ApiRoutes.orders.export}?status=SHIPPED&q=ana&createdFrom=2026-11-10&createdTo=2026-11-10&scheduledDeliveryFrom=2026-11-12`
      )

      expect(view).toMatchObject({ type: ExportTypes.ORDERS, status: ExportStatus.PENDING })
      const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(row.storeId).toBe(ctx.storeA.id)
      expect(row.requestedBy).toBe(ctx.adminA.id)
      // The day it was made, on the clock of the store (UTC-6): from 06:00 UTC to 06:00 UTC of the next day
      expect(row.filters).toEqual({
        q: 'ana',
        status: OrderStatus.SHIPPED,
        createdFrom: '2026-11-10T06:00:00.000Z',
        createdBefore: '2026-11-11T06:00:00.000Z',
        scheduledDeliveryFrom: '2026-11-12'
      })
    })

    it('refuses a query the list would refuse, and a filter it does not have', async () => {
      const bad = [
        'status=NOPE',
        'scheduledDeliveryOn=today&scheduledDeliveryFrom=2026-11-01',
        'createdFrom=2026-11-10&createdTo=2026-11-01',
        'storeId=x',
        'limit=5',
        'cursor=abc'
      ]
      for (const query of bad) {
        const response = await asAdmin().get(`${ApiRoutes.orders.export}?${query}`)
        expect(response.status).toBeGreaterThanOrEqual(400)
        expect(response.status).toBeLessThan(500)
      }
    })

    it('writes one row per order in cents, defuses a formula, and leaves out the notes, the other stores and the payment reference', async () => {
      const buyer = await createCustomer(owner, {
        storeId: ctx.storeA.id,
        name: '=HYPERLINK("x")'
      })
      await owner.customer.update({
        where: { id: buyer.id },
        data: { email: `${prefix}-buyer@example.com` }
      })
      const foreignCustomer = await createCustomer(owner, {
        storeId: ctx.storeB.id,
        name: 'Foreign'
      })
      const mine = await makeOrder(ctx.storeA.id, buyer.id, {
        number: `${prefix}-0001`,
        totalCents: 2501,
        internalNotes: 'secret internal text',
        packingNotes: 'secret packing text',
        customerNotes: 'secret customer text',
        paymentReference: 'REF-SECRET-1'
      })
      const foreign = await makeOrder(ctx.storeB.id, foreignCustomer.id, {
        number: `${prefix}-FOREIGN`
      })

      const file = await made((await request(ApiRoutes.orders.export)).id)

      expect(file.startsWith(BOM + 'order_number,created_at,status')).toBe(true)
      const row = lines(file).find(line => line.startsWith(`${prefix}-0001`)) ?? ''
      expect(row).toContain(`'=HYPERLINK(""x"")`)
      expect(row).toContain('CONFIRMED')
      expect(row).toContain(',2501,')
      expect(row).toContain(`${prefix}-buyer@example.com`)
      expect(file).not.toContain('secret internal text')
      expect(file).not.toContain('secret packing text')
      expect(file).not.toContain('secret customer text')
      expect(file).not.toContain('REF-SECRET-1')
      expect(file).not.toContain(foreign.id)
      expect(file).not.toContain(`${prefix}-FOREIGN`)
      expect(mine.id).toBeDefined()
    })

    it('holds the rows the list shows: status, text of the number or the customer, the day made and the scheduled day', async () => {
      await owner.store.update({
        where: { id: ctx.storeA.id },
        data: { timezone: 'America/El_Salvador' }
      })
      const ana = await createCustomer(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-Ana Filter`
      })
      const luis = await createCustomer(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-Luis Filter`
      })
      // 03:30 UTC of the 11th is still the evening of the 10th in El Salvador
      const lateEvening = await makeOrder(ctx.storeA.id, ana.id, {
        number: `${prefix}-F1`,
        createdAt: '2026-11-11T03:30:00.000Z',
        scheduledDeliveryDate: '2026-11-12'
      })
      const nextDay = await makeOrder(ctx.storeA.id, luis.id, {
        number: `${prefix}-F2`,
        status: OrderStatus.SHIPPED,
        createdAt: '2026-11-11T07:00:00.000Z'
      })

      const byCustomer = await made(
        (await request(`${ApiRoutes.orders.export}?q=${prefix}-Ana`)).id
      )
      expect(byCustomer).toContain(`${prefix}-F1`)
      expect(byCustomer).not.toContain(`${prefix}-F2`)

      const byNumber = await made((await request(`${ApiRoutes.orders.export}?q=${prefix}-F2`)).id)
      expect(byNumber).toContain(`${prefix}-F2`)
      expect(byNumber).not.toContain(`${prefix}-F1`)

      const byStatus = await made(
        (await request(`${ApiRoutes.orders.export}?status=SHIPPED&customerId=${luis.id}`)).id
      )
      expect(lines(byStatus)).toHaveLength(2)

      const byDay = await made(
        (await request(`${ApiRoutes.orders.export}?createdFrom=2026-11-10&createdTo=2026-11-10`)).id
      )
      expect(byDay).toContain(lateEvening.orderNumber)
      expect(byDay).not.toContain(nextDay.orderNumber)

      const bySchedule = await made(
        (
          await request(
            `${ApiRoutes.orders.export}?scheduledDeliveryFrom=2026-11-12&scheduledDeliveryTo=2026-11-12`
          )
        ).id
      )
      expect(bySchedule).toContain(lateEvening.orderNumber)
      expect(bySchedule).not.toContain(nextDay.orderNumber)
    })

    it('audits the file with its row count and lists the kind in the exports center', async () => {
      const customer = await createCustomer(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-audited`
      })
      await makeOrder(ctx.storeA.id, customer.id, { number: `${prefix}-AUD` })
      const view = await request(`${ApiRoutes.orders.export}?q=${prefix}-AUD`)
      await made(view.id)

      const [entry] = await waitForAuditEntries(owner, {
        storeId: ctx.storeA.id,
        action: AuditAction.ORDER_EXPORTED,
        resourceId: view.id
      })
      expect(entry?.userId).toBe(ctx.adminA.id)
      expect(entry?.metadata).toMatchObject({ rowCount: 1 })
      const list = await asAdmin().get(`${ApiRoutes.exports.list}?type=${ExportTypes.ORDERS}`)
      expect((list.body as PageBody).data.map(item => item.id)).toContain(view.id)
    })
  })

  describe('the audit log file', () => {
    it('writes the rows of the store with the columns of the viewer, defuses a formula, and leaves out other stores and rows with no store', async () => {
      const action = `${prefix}.audit-file`
      const row = (storeId: string | null, userId: string, extra: Record<string, unknown> = {}) =>
        owner.auditLog.create({
          data: { action, storeId, userId, resourceType: 'order', resourceId: 'o-1', ...extra },
          select: { id: true }
        })
      const mine = await row(ctx.storeA.id, ctx.adminA.id, {
        userAgent: '=HYPERLINK("x")',
        metadata: { count: 2 }
      })
      await row(ctx.storeB.id, ctx.adminB.id)
      await row(null, ctx.adminA.id)

      const view = await request(`${ApiRoutes.organizations.auditLogExport}?action=${action}`)
      const file = await made(view.id)

      const lines = file.replace(BOM, '').trim().split('\r\n')
      expect(lines[0]).toBe(
        'id,timestamp,action,user_id,resource_type,resource_id,ip_address,user_agent,metadata'
      )
      expect(lines).toHaveLength(2)
      expect(lines[1]).toContain(mine.id)
      expect(lines[1]).toContain(`'=HYPERLINK`)
      expect(lines[1]).toContain('""count"":2')
      const settled = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(settled.rowCount).toBe(1)
    })

    it('needs org:view_audit_log, shows the export to who made it, and audits it as audit_log.exported', async () => {
      expect(
        (await api(app, ctx.agentA, ctx.storeA).get(ApiRoutes.organizations.auditLogExport)).status
      ).toBe(FORBIDDEN)
      const view = await request(ApiRoutes.organizations.auditLogExport)
      await made(view.id)

      const [entry] = await waitForAuditEntries(owner, {
        storeId: ctx.storeA.id,
        action: AuditAction.AUDIT_LOG_EXPORTED,
        resourceId: view.id
      })
      expect(entry?.userId).toBe(ctx.adminA.id)
      const list = await asAdmin().get(`${ApiRoutes.exports.list}?type=${ExportTypes.AUDIT_LOG}`)
      expect((list.body as PageBody).data.map(item => item.id)).toContain(view.id)
      // A member who cannot read the log does not see the export even if they asked for one before they lost the right
      const lost = await createActor(owner, app, {
        prefix,
        name: 'audit-lost',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: (
          await createRole(owner, {
            storeId: ctx.storeA.id,
            permissions: [Permissions.CUSTOMERS_EXPORT]
          })
        ).id
      })
      await owner.export.update({ where: { id: view.id }, data: { requestedBy: lost.id } })
      const hidden = await api(app, lost, ctx.storeA).get(`${ApiRoutes.exports.byId(view.id)}`)
      expect(hidden.status).toBe(NOT_FOUND)
      // Nor does the Admin of another store, who holds the same permission, see or download it
      const other = api(app, ctx.adminB, ctx.storeB)
      expect((await other.get(ApiRoutes.exports.byId(view.id))).status).toBe(NOT_FOUND)
      expect((await other.get(ApiRoutes.exports.download(view.id))).status).toBe(NOT_FOUND)
    })
  })

  describe('telling that an export settled', () => {
    // The events that reach the listeners of the api, the way the bridge would hand them over
    function hear(event: string): jest.Mock {
      const handler = jest.fn()
      app.get(EventEmitter2).on(event, handler)
      return handler
    }

    it('announces a ready export with ids and the kind, and nothing of the file', async () => {
      const heard = hear(Events.EXPORT_READY)
      const view = await request(ApiRoutes.customers.export)

      await made(view.id)

      expect(heard).toHaveBeenCalledWith({
        storeId: ctx.storeA.id,
        exportId: view.id,
        requestedBy: ctx.adminA.id,
        exportType: ExportTypes.CUSTOMERS
      })
    })

    it('announces a failed export once, and a ready one that is generated again not at all', async () => {
      const failed = hear(Events.EXPORT_FAILED)
      const ready = hear(Events.EXPORT_READY)
      const row = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: ctx.adminA.id,
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          filters: { q: 5 },
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })
      await expect(generator.generate(ctx.storeA.id, row.id, false)).rejects.toThrow('does not fit')
      await expect(generator.generate(ctx.storeA.id, row.id, false)).resolves.toBeUndefined()

      expect(failed).toHaveBeenCalledTimes(1)
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ exportId: row.id }))
      expect(ready).not.toHaveBeenCalledWith(expect.objectContaining({ exportId: row.id }))
    })
  })

  describe('the conversations file', () => {
    it('needs both permissions and holds a row per message, without the lines of the platform (the order lines too), the notes of the team or the text of a deleted message', async () => {
      const supervisor = await createActor(owner, app, {
        prefix,
        name: 'supervisor',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: ctx.roleIds[RoleNames.SUPERVISOR]
      })
      const denied = await api(app, ctx.agentA, ctx.storeA).get(ApiRoutes.conversations.export)
      expect(denied.status).toBe(FORBIDDEN)

      const conversation = await createConversationOf(owner, { storeId: ctx.storeA.id })
      const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 10, minutes))
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'first line',
        createdAt: at(1)
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'a system line',
        type: MessageType.SYSTEM,
        authorType: AuthorType.SYSTEM,
        createdAt: at(2)
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'an order line',
        type: MessageType.ORDER_SUMMARY,
        authorType: AuthorType.SYSTEM,
        createdAt: at(2)
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'a private note',
        type: MessageType.INTERNAL_NOTE,
        createdAt: at(3)
      })
      const removed = await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'the customer regrets this',
        createdAt: at(4)
      })
      await owner.message.update({
        where: { id: removed.id },
        data: { deletedAt: new Date(), deletedByType: AuthorType.CUSTOMER }
      })
      const other = await createConversationOf(owner, { storeId: ctx.storeB.id })
      await createMessage(owner, {
        storeId: ctx.storeB.id,
        conversationId: other.id,
        content: 'secret of store B'
      })

      const response = await api(app, supervisor, ctx.storeA).get(ApiRoutes.conversations.export)
      expect(response.status).toBe(ACCEPTED)
      const file = await made((response.body as ExportBody).id)

      expect(file.startsWith(BOM + 'conversation_id,message_id,sent_at')).toBe(true)
      expect(file).toContain('first line')
      expect(file).not.toContain('a system line')
      expect(file).not.toContain('an order line')
      expect(file).not.toContain('a private note')
      expect(file).not.toContain('the customer regrets this')
      expect(file).not.toContain('secret of store B')
      // The deleted message is still a row, without its text, and says so
      expect(file).toContain(removed.id)
      expect(file).toContain(',true,\r\n')
    })

    it('leaves out a reply that was thrown away: not a row, not an id, not a word of it', async () => {
      const supervisor = await createActor(owner, app, {
        prefix,
        name: 'supervisor-discarded',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: ctx.roleIds[RoleNames.SUPERVISOR]
      })
      const conversation = await createConversationOf(owner, { storeId: ctx.storeA.id })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'the customer wrote this'
      })
      const thrown = await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'a reply that never went',
        authorType: AuthorType.AGENT
      })
      const now = new Date()
      await owner.message.update({
        where: { id: thrown.id },
        data: { discardedAt: now, deletedAt: now, deletedByType: AuthorType.AGENT }
      })

      const response = await api(app, supervisor, ctx.storeA).get(ApiRoutes.conversations.export)
      const file = await made((response.body as ExportBody).id)

      expect(file).toContain('the customer wrote this')
      expect(file).not.toContain(thrown.id)
      expect(file).not.toContain('a reply that never went')
    })

    it('holds only what the member could see when they asked', async () => {
      const agentRole = await createRole(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-agent-with-export`,
        permissions: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT]
      })
      const agent = await createActor(owner, app, {
        prefix,
        name: 'agent-with-export',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: agentRole.id
      })
      const mine = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        assignedTo: agent.id
      })
      const nobodys = await createConversationOf(owner, { storeId: ctx.storeA.id })
      const theirs = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        assignedTo: ctx.adminA.id
      })
      for (const [conversation, text] of [
        [mine, 'for-agent'],
        [nobodys, 'for-nobody'],
        [theirs, 'for-admin']
      ] as const) {
        await createMessage(owner, {
          storeId: ctx.storeA.id,
          conversationId: conversation.id,
          content: text
        })
      }
      // An agent without VIEW_ALL: what the row freezes is the permissions held at the request
      const row = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: agent.id,
          type: ExportTypes.CONVERSATIONS,
          format: ExportFormats.CSV,
          filters: {
            filter: {},
            viewer: { userId: agent.id, held: [Permissions.CONVERSATIONS_VIEW] }
          },
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })

      const file = await made(row.id)

      expect(file).toContain('for-agent')
      expect(file).toContain('for-nobody')
      expect(file).not.toContain('for-admin')
    })

    describe('the bulk action Export CSV', () => {
      interface BulkBody {
        succeeded: string[]
        failed: { id: string; code: string }[]
        truncated: boolean
        exported?: number
      }
      const seed = async (text: string, extra: { assignedTo?: string } = {}) => {
        const conversation = await createConversationOf(owner, {
          storeId: ctx.storeA.id,
          ...extra
        })
        await createMessage(owner, {
          storeId: ctx.storeA.id,
          conversationId: conversation.id,
          content: text
        })
        return conversation
      }
      const bulk = (as: typeof ctx.adminA, body: object) =>
        api(app, as, ctx.storeA).post(ApiRoutes.conversations.bulk).send(body)
      const lastExport = () =>
        owner.export.findFirstOrThrow({
          where: { storeId: ctx.storeA.id, type: ExportTypes.CONVERSATIONS },
          orderBy: { createdAt: 'desc' }
        })

      it('needs the export permission', async () => {
        const one = await seed('bulk-denied')
        const response = await bulk(ctx.agentA, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [one.id]
        })
        expect(response.status).toBe(FORBIDDEN)
      })

      it('makes one file of the ticked conversations and leaves out those the member may not see', async () => {
        const wanted = await seed('bulk-wanted')
        const notTicked = await seed('bulk-not-ticked')
        const elsewhere = await createConversationOf(owner, { storeId: ctx.storeB.id })
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [wanted.id, elsewhere.id]
        })
        expect(response.status).toBe(OK)
        const body = response.body as BulkBody
        expect(body.succeeded).toEqual([wanted.id])
        expect(body.failed).toEqual([{ id: elsewhere.id, code: ErrorCodes.RESOURCE_NOT_FOUND }])

        const row = await lastExport()
        expect(row.requestedBy).toBe(ctx.adminA.id)
        const file = await made(row.id)
        expect(file).toContain('bulk-wanted')
        expect(file).not.toContain('bulk-not-ticked')
        expect(file).not.toContain(notTicked.id)
      })

      it('names the plugin that wrote a message, and leaves the column empty for the rest (N-O23-02)', async () => {
        const conversation = await seed('plugin-export-customer')
        const pluginId = randomUUID()
        await createMessage(owner, {
          storeId: ctx.storeA.id,
          conversationId: conversation.id,
          content: 'plugin-export-reply',
          authorType: AuthorType.SYSTEM,
          authorPluginId: pluginId
        })
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [conversation.id]
        })
        expect(response.status).toBe(OK)
        const file = await made((await lastExport()).id)
        const [header = '', ...lines] = file.split('\r\n')
        expect(header.split(',').at(-1)).toBe('plugin_id')
        const cell = (text: string) =>
          (lines.find(line => line.includes(text)) ?? '').split(',').at(-1)
        expect(cell('plugin-export-reply')).toBe(pluginId)
        expect(cell('plugin-export-customer')).toBe('')
      })

      it('does not export the conversation another agent holds to an agent who may not see it', async () => {
        const supervisorOnly = await createRole(owner, {
          storeId: ctx.storeA.id,
          permissions: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT]
        })
        const member = await createActor(owner, app, {
          prefix,
          name: 'bulk-exporter',
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          roleId: supervisorOnly.id
        })
        const mine = await seed('bulk-mine', { assignedTo: member.id })
        const theirs = await seed('bulk-theirs', { assignedTo: ctx.adminA.id })

        const response = await bulk(member, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [mine.id, theirs.id]
        })

        expect(response.status).toBe(OK)
        const body = response.body as BulkBody
        expect(body.succeeded).toEqual([mine.id])
        expect(body.failed.map(failure => failure.id)).toEqual([theirs.id])
        const file = await made((await lastExport()).id)
        expect(file).toContain('bulk-mine')
        expect(file).not.toContain('bulk-theirs')
      })

      it('leaves out a conversation reassigned to someone else between the request and the file, for a ticked selection and for a filter', async () => {
        const supervisorOnly = await createRole(owner, {
          storeId: ctx.storeA.id,
          permissions: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT]
        })
        const member = await createActor(owner, app, {
          prefix,
          name: 'bulk-reassigned',
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          roleId: supervisorOnly.id
        })
        const tag = await createTag(owner, { storeId: ctx.storeA.id, name: `${prefix}-reassign` })
        const seedMine = async (text: string) => {
          const conversation = await seed(text, { assignedTo: member.id })
          await owner.conversation.update({
            where: { id: conversation.id },
            data: { tags: { connect: { id: tag.id } } }
          })
          return conversation
        }
        const keptById = await seedMine('reassign-kept-by-id')
        const movedById = await seedMine('reassign-moved-by-id')
        const movedByFilter = await seedMine('reassign-moved-by-filter')

        const selection = await bulk(member, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [keptById.id, movedById.id]
        })
        expect(selection.status).toBe(OK)
        expect((selection.body as BulkBody).succeeded).toEqual([keptById.id, movedById.id])
        const selectionRow = await lastExport()
        expect(selectionRow.filters).toMatchObject({
          conversationIds: [keptById.id, movedById.id]
        })
        const filtered = await bulk(member, {
          action: BulkActions.EXPORT_CSV,
          filter: { tagId: tag.id }
        })
        expect(filtered.status).toBe(OK)
        const filterRow = await lastExport()

        // The row froze who asked and what they may do, not who holds each conversation: another agent takes two of
        // them in the seconds before the worker makes the files. The file never holds more than the requester sees
        // when it is written (reading the assignment then, and not freezing it, is what keeps it so: a frozen list
        // would carry a conversation the requester has since lost)
        await owner.conversation.updateMany({
          where: { id: { in: [movedById.id, movedByFilter.id] } },
          data: { assignedTo: ctx.adminA.id }
        })

        const byIds = await made(selectionRow.id)
        expect(byIds).toContain('reassign-kept-by-id')
        expect(byIds).not.toContain('reassign-moved-by-id')
        const byFilter = await made(filterRow.id)
        expect(byFilter).toContain('reassign-kept-by-id')
        expect(byFilter).not.toContain('reassign-moved-by-id')
        expect(byFilter).not.toContain('reassign-moved-by-filter')
      })

      it('reads the assignment when the file is written in the other direction too: a filter takes in what the requester now holds, a selection never grows', async () => {
        const supervisorOnly = await createRole(owner, {
          storeId: ctx.storeA.id,
          permissions: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT]
        })
        const member = await createActor(owner, app, {
          prefix,
          name: 'bulk-gains',
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          roleId: supervisorOnly.id
        })
        const tag = await createTag(owner, { storeId: ctx.storeA.id, name: `${prefix}-gain` })
        const mine = await seed('gain-mine', { assignedTo: member.id })
        const gained = await seed('gain-gained', { assignedTo: ctx.adminA.id })
        for (const conversation of [mine, gained]) {
          await owner.conversation.update({
            where: { id: conversation.id },
            data: { tags: { connect: { id: tag.id } } }
          })
        }

        const selection = await bulk(member, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [mine.id, gained.id]
        })
        expect((selection.body as BulkBody).succeeded).toEqual([mine.id])
        const selectionRow = await lastExport()
        await bulk(member, { action: BulkActions.EXPORT_CSV, filter: { tagId: tag.id } })
        const filterRow = await lastExport()

        await owner.conversation.update({
          where: { id: gained.id },
          data: { assignedTo: member.id }
        })

        const byIds = await made(selectionRow.id)
        expect(byIds).toContain('gain-mine')
        expect(byIds).not.toContain('gain-gained')
        const byFilter = await made(filterRow.id)
        expect(byFilter).toContain('gain-mine')
        expect(byFilter).toContain('gain-gained')
      })

      it('writes no file when nothing ticked can be seen', async () => {
        const before = await owner.export.count({ where: { storeId: ctx.storeA.id } })
        const elsewhere = await createConversationOf(owner, { storeId: ctx.storeB.id })
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          conversationIds: [elsewhere.id]
        })
        expect(response.status).toBe(OK)
        expect((response.body as BulkBody).succeeded).toEqual([])
        expect(await owner.export.count({ where: { storeId: ctx.storeA.id } })).toBe(before)
      })

      it('exports what a filter matches', async () => {
        const tagged = await seed('bulk-by-filter')
        const tag = await createTag(owner, { storeId: ctx.storeA.id, name: `${prefix}-export` })
        await owner.conversation.update({
          where: { id: tagged.id },
          data: { tags: { connect: { id: tag.id } } }
        })
        await seed('bulk-untagged')
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          filter: { tagId: tag.id }
        })
        expect(response.status).toBe(OK)
        const body = response.body as BulkBody
        // A filter keeps the filter, not ids: the answer counts, it does not list
        expect(body).toMatchObject({ succeeded: [], failed: [], truncated: false, exported: 1 })
        const row = await lastExport()
        expect(row.filters).toMatchObject({ filter: { tagId: tag.id } })
        expect(row.filters).not.toHaveProperty('conversationIds')
        const file = await made(row.id)
        expect(file).toContain('bulk-by-filter')
        expect(file).not.toContain('bulk-untagged')
      })

      it('exports every conversation of a filter, past the limit of the other bulk actions', async () => {
        const total = BulkLimits.MAX_ITEMS + 1
        const batch = 25
        for (let from = 0; from < total; from += batch) {
          await Promise.all(
            Array.from({ length: Math.min(batch, total - from) }, (_, offset) =>
              seed(`bulk-over-limit-${String(from + offset)};`)
            )
          )
        }
        // The builder opens its conversations on Instagram
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          filter: { channelType: ChannelIds.INSTAGRAM }
        })
        expect(response.status).toBe(OK)
        const body = response.body as BulkBody
        expect(body.truncated).toBe(false)
        expect(body.exported).toBeGreaterThan(BulkLimits.MAX_ITEMS)

        const file = await made((await lastExport()).id)
        expect(file.split('bulk-over-limit-').length - 1).toBe(total)
      })

      it('writes no file when a filter matches nothing', async () => {
        const before = await owner.export.count({ where: { storeId: ctx.storeA.id } })
        const response = await bulk(ctx.adminA, {
          action: BulkActions.EXPORT_CSV,
          filter: { tagId: randomUUID() }
        })
        expect(response.status).toBe(OK)
        expect(response.body).toMatchObject({ succeeded: [], exported: 0 })
        expect(await owner.export.count({ where: { storeId: ctx.storeA.id } })).toBe(before)
      })
    })

    it('refuses the history of what was archived to who may not archive', async () => {
      const supervisorOnly = await createRole(owner, {
        storeId: ctx.storeA.id,
        permissions: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT]
      })
      const member = await createActor(owner, app, {
        prefix,
        name: 'exporter',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: supervisorOnly.id
      })

      const response = await api(app, member, ctx.storeA).get(
        `${ApiRoutes.conversations.export}?status=ARCHIVED`
      )

      expect(response.status).toBe(FORBIDDEN)
    })
  })

  describe('the exports center', () => {
    it('lists only the exports of the member, newest first, and reads one by id', async () => {
      const first = await request(ApiRoutes.customers.export)
      await made(first.id)
      const second = await request(ApiRoutes.customers.export)

      const list = await asAdmin().get(ApiRoutes.exports.list)
      expect(list.status).toBe(OK)
      const ids = (list.body as PageBody).data.map(item => item.id)
      expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id))

      const one = await asAdmin().get(ApiRoutes.exports.byId(second.id))
      expect(one.status).toBe(OK)
      expect((one.body as ExportBody).id).toBe(second.id)
    })

    describe('narrowing the list', () => {
      const seed = (data: { type: string; status: string; expiresAt?: Date; progress?: number }) =>
        owner.export.create({
          data: {
            storeId: ctx.storeA.id,
            requestedBy: ctx.adminA.id,
            type: data.type,
            format: ExportFormats.CSV,
            status: data.status,
            progress: data.progress,
            expiresAt: data.expiresAt ?? new Date(Date.now() + 86_400_000)
          }
        })
      const idsOf = async (query: string): Promise<string[]> => {
        const response = await asAdmin().get(`${ApiRoutes.exports.list}?${query}`)
        expect(response.status).toBe(OK)
        return (response.body as PageBody).data.map(item => item.id)
      }

      it('keeps one kind, and one state, and the two together', async () => {
        const customersReady = await seed({
          type: ExportTypes.CUSTOMERS,
          status: ExportStatus.READY
        })
        const customersFailed = await seed({
          type: ExportTypes.CUSTOMERS,
          status: ExportStatus.FAILED
        })
        const zipReady = await seed({ type: ExportTypes.MEDIA_ZIP, status: ExportStatus.READY })

        const customers = await idsOf(`type=${ExportTypes.CUSTOMERS}`)
        expect(customers).toEqual(expect.arrayContaining([customersReady.id, customersFailed.id]))
        expect(customers).not.toContain(zipReady.id)

        const failed = await idsOf(`status=${ExportStatus.FAILED}`)
        expect(failed).toContain(customersFailed.id)
        expect(failed).not.toContain(customersReady.id)

        const both = await idsOf(`type=${ExportTypes.CUSTOMERS}&status=${ExportStatus.READY}`)
        expect(both).toContain(customersReady.id)
        expect(both).not.toEqual(expect.arrayContaining([customersFailed.id, zipReady.id]))
      })

      it('counts a ready file past its date as expired, as the row says, and not as ready', async () => {
        const lapsed = await seed({
          type: ExportTypes.CUSTOMERS,
          status: ExportStatus.READY,
          expiresAt: new Date(Date.now() - 60_000)
        })
        const marked = await seed({ type: ExportTypes.CUSTOMERS, status: ExportStatus.EXPIRED })

        const expired = await idsOf(`status=${ExportStatus.EXPIRED}`)
        const ready = await idsOf(`status=${ExportStatus.READY}`)

        expect(expired).toEqual(expect.arrayContaining([lapsed.id, marked.id]))
        expect(ready).not.toContain(lapsed.id)
      })

      it('pages through a filter that needs an OR beside the cursor of the page', async () => {
        const expired = await Promise.all(
          [1, 2, 3].map(() => seed({ type: ExportTypes.CUSTOMERS, status: ExportStatus.EXPIRED }))
        )
        const first = await asAdmin().get(
          `${ApiRoutes.exports.list}?status=${ExportStatus.EXPIRED}&limit=1`
        )
        const page = first.body as PageBody
        expect(page.data).toHaveLength(1)
        const second = await asAdmin().get(
          `${ApiRoutes.exports.list}?status=${ExportStatus.EXPIRED}&limit=1&cursor=${page.nextCursor ?? ''}`
        )
        const next = (second.body as PageBody).data
        expect(next).toHaveLength(1)
        expect(next[0]?.id).not.toBe(page.data[0]?.id)
        expect(expired.length).toBeGreaterThan(2)
      })

      it('does not give a kind the role may not make because the filter names it', async () => {
        const role = await createRole(owner, {
          storeId: ctx.storeA.id,
          permissions: [Permissions.MEDIA_DOWNLOAD_ALL]
        })
        const member = await createActor(owner, app, {
          prefix,
          name: 'media-filter',
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          roleId: role.id
        })
        const mine = await owner.export.create({
          data: {
            storeId: ctx.storeA.id,
            requestedBy: member.id,
            type: ExportTypes.CUSTOMERS,
            format: ExportFormats.CSV,
            expiresAt: new Date(Date.now() + 86_400_000)
          }
        })

        const response = await api(app, member, ctx.storeA).get(
          `${ApiRoutes.exports.list}?type=${ExportTypes.CUSTOMERS}`
        )

        expect(response.status).toBe(OK)
        expect((response.body as PageBody).data.map(item => item.id)).not.toContain(mine.id)
      })

      it('refuses a kind or a state it does not know', async () => {
        expect((await asAdmin().get(`${ApiRoutes.exports.list}?type=invoices`)).status).toBe(400)
        expect((await asAdmin().get(`${ApiRoutes.exports.list}?status=paused`)).status).toBe(400)
      })
    })

    describe('the progress of a file', () => {
      it('shows the percent while the file is made and none once it is ready', async () => {
        const view = await request(ApiRoutes.customers.export)
        await owner.export.update({ where: { id: view.id }, data: { progress: 40 } })

        const during = await asAdmin().get(ApiRoutes.exports.byId(view.id))
        expect((during.body as ExportBody).progress).toBe(40)

        await made(view.id)

        const after = await asAdmin().get(ApiRoutes.exports.byId(view.id))
        expect((after.body as ExportBody).progress).toBeNull()
        const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
        expect(row.progress).toBeNull()
      })
    })

    it('shows an export to who asked for it and to nobody else: another member, another store, an agent', async () => {
      const view = await request(ApiRoutes.customers.export)
      const colleague = await createActor(owner, app, {
        prefix,
        name: 'colleague',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: ctx.roleIds[RoleNames.ADMIN]
      })

      const colleagueSees = await api(app, colleague, ctx.storeA).get(
        ApiRoutes.exports.byId(view.id)
      )
      const otherStore = await api(app, ctx.adminA2, ctx.storeA2).get(
        ApiRoutes.exports.byId(view.id)
      )
      const claimingOwnStore = await api(app, ctx.adminB, ctx.storeB).get(
        ApiRoutes.exports.byId(view.id)
      )
      const agent = await api(app, ctx.agentA, ctx.storeA).get(ApiRoutes.exports.list)
      const colleagueList = await api(app, colleague, ctx.storeA).get(ApiRoutes.exports.list)

      expect(colleagueSees.status).toBe(NOT_FOUND)
      expect(otherStore.status).toBe(NOT_FOUND)
      expect(claimingOwnStore.status).toBe(NOT_FOUND)
      expect(agent.status).toBe(FORBIDDEN)
      expect((colleagueList.body as PageBody).data.map(item => item.id)).not.toContain(view.id)
    })

    it('does not show a kind the role may no longer make', async () => {
      const view = await request(ApiRoutes.customers.export)
      // The same member, with a role that has lost CUSTOMERS_EXPORT but still exports media
      const role = await createRole(owner, {
        storeId: ctx.storeA.id,
        permissions: [Permissions.MEDIA_DOWNLOAD_ALL]
      })
      const member = await createActor(owner, app, {
        prefix,
        name: 'media-only',
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: role.id
      })
      await owner.export.update({ where: { id: view.id }, data: { requestedBy: member.id } })

      const response = await api(app, member, ctx.storeA).get(ApiRoutes.exports.byId(view.id))

      expect(response.status).toBe(NOT_FOUND)
    })

    it('does not give a link while the file is being made, and gives one when it is ready', async () => {
      const view = await request(ApiRoutes.customers.export)

      const early = await asAdmin().get(ApiRoutes.exports.download(view.id))
      expect(early.status).toBe(CONFLICT)
      expect((early.body as ErrorBody).error.code).toBe(ErrorCodes.EXPORT_NOT_READY)

      await made(view.id)
      const ready = await asAdmin().get(ApiRoutes.exports.download(view.id))
      expect(ready.status).toBe(OK)
      const { url, filename } = ready.body as DownloadBody
      expect(filename).toMatch(/^customers-\d{4}-\d{2}-\d{2}\.csv$/)

      const file = await fetch(url)
      expect(file.status).toBe(OK)
      expect(file.headers.get('content-type')).toContain('text/csv')
      expect(file.headers.get('content-disposition')).toContain('attachment')
    })

    it('refuses the download of a failed export and of an expired one', async () => {
      const failed = await request(ApiRoutes.customers.export)
      await owner.export.update({
        where: { id: failed.id },
        data: { status: ExportStatus.FAILED, error: ErrorCodes.EXPORT_FAILED }
      })
      const expired = await request(ApiRoutes.customers.export)
      const file = await made(expired.id)
      expect(file).toContain('id,name')
      await owner.export.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1000) }
      })

      const failedResponse = await asAdmin().get(ApiRoutes.exports.download(failed.id))
      const expiredResponse = await asAdmin().get(ApiRoutes.exports.download(expired.id))

      expect((failedResponse.body as ErrorBody).error.code).toBe(ErrorCodes.EXPORT_FAILED)
      expect(expiredResponse.status).toBe(GONE)
      expect((expiredResponse.body as ErrorBody).error.code).toBe(ErrorCodes.EXPORT_EXPIRED)
      const view = await asAdmin().get(ApiRoutes.exports.byId(expired.id))
      expect((view.body as ExportBody).status).toBe(ExportStatus.EXPIRED)
    })

    it('stops a store from piling up exports of personal data', async () => {
      await owner.export.updateMany({
        where: { storeId: ctx.storeA.id, status: ExportStatus.PENDING },
        data: { status: ExportStatus.FAILED }
      })
      for (let count = 0; count < ExportLimits.MAX_ACTIVE_PER_STORE; count += 1) {
        await request(ApiRoutes.customers.export)
      }

      const response = await asAdmin().get(ApiRoutes.customers.export)

      expect(response.status).toBe(TOO_MANY)
      expect((response.body as ErrorBody).error.code).toBe(ErrorCodes.RATE_LIMIT_EXCEEDED)
    })
    it('lets one of a burst of requests of one plugin installation through, and a burst of people up to the store ceiling', async () => {
      await owner.export.updateMany({
        where: { storeId: ctx.storeA.id, status: ExportStatus.PENDING },
        data: { status: ExportStatus.FAILED }
      })
      const service = app.get(ExportsService, { strict: false })
      // Called by hand, outside a request: each ask opens the context its route would (the store of the case and its
      // organization), one transaction per ask as one per request
      const ask = (userId: string) =>
        inStoreContext(
          app.get(PrismaService, { strict: false }),
          { storeId: ctx.storeA.id, organizationId: ctx.orgA.id },
          () =>
            service.request({
              storeId: ctx.storeA.id,
              userId,
              type: ExportTypes.ANALYTICS,
              format: ExportFormats.CSV,
              filters: {}
            })
        )

      const pluginUser = pluginUserId(randomUUID())
      const pluginBurst = await Promise.allSettled(Array.from({ length: 5 }, () => ask(pluginUser)))

      expect(pluginBurst.filter(result => result.status === 'fulfilled')).toHaveLength(
        ExportLimits.MAX_ACTIVE_PER_PLUGIN
      )
      await owner.export.updateMany({
        where: { storeId: ctx.storeA.id, status: ExportStatus.PENDING },
        data: { status: ExportStatus.FAILED }
      })
      const peopleBurst = await Promise.allSettled(
        Array.from({ length: 8 }, () => ask(ctx.adminA.id))
      )

      expect(peopleBurst.filter(result => result.status === 'fulfilled')).toHaveLength(
        ExportLimits.MAX_ACTIVE_PER_STORE
      )
    })
  })

  describe('the cleanup', () => {
    it('deletes the file past its date and gives up on an export whose job is gone', async () => {
      const view = await request(ApiRoutes.customers.export)
      await made(view.id)
      const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      await owner.export.update({
        where: { id: view.id },
        data: { expiresAt: new Date(Date.now() - 1000) }
      })
      const lost = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: ctx.adminA.id,
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          createdAt: new Date(Date.now() - (ExportLimits.PENDING_GIVE_UP_HOURS + 1) * 3_600_000),
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })

      // The upload of a worker that died before the row turned ready
      const orphan = StorageKeys.export(ctx.storeA.id, lost.id, 'customers-2026-11-01.csv')
      await storage.put(orphan, Buffer.from('x'), 'text/csv')
      keys.push(orphan)

      const report = await cleaner.run()

      expect(await storage.head(orphan)).toBeNull()
      expect(report.filesDeleted).toBeGreaterThanOrEqual(1)
      expect(await storage.head(row.key ?? '')).toBeNull()
      const after = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      expect(after).toMatchObject({ status: ExportStatus.EXPIRED, key: null })
      const gaveUp = await owner.export.findUniqueOrThrow({ where: { id: lost.id } })
      expect(gaveUp).toMatchObject({ status: ExportStatus.FAILED, error: ErrorCodes.EXPORT_FAILED })
    })
  })

  it('keeps going when the file of one expired export cannot be deleted', async () => {
    const make = async (): Promise<{ id: string; key: string }> => {
      const view = await request(ApiRoutes.customers.export)
      await made(view.id)
      const row = await owner.export.update({
        where: { id: view.id },
        data: { expiresAt: new Date(Date.now() - 1000) }
      })
      return { id: row.id, key: row.key ?? '' }
    }
    const stuck = await make()
    const fine = await make()
    const realDelete = storage.delete.bind(storage)
    const spy = jest.spyOn(storage, 'delete').mockImplementation(async key => {
      if (key === stuck.key) throw new Error('bucket refused')
      await realDelete(key)
    })

    await cleaner.run()
    spy.mockRestore()

    expect((await owner.export.findUniqueOrThrow({ where: { id: fine.id } })).status).toBe(
      ExportStatus.EXPIRED
    )
    expect((await owner.export.findUniqueOrThrow({ where: { id: stuck.id } })).status).toBe(
      ExportStatus.READY
    )
  })

  describe('the files of an export that did not become ready', () => {
    const HOUR = 3_600_000
    const DAY = 24 * HOUR

    // A settled export and a file under its prefix, as the worker leaves them when the bucket refuses to delete
    async function leftBehind(
      status: string,
      settledAgoMs: number,
      withKey: boolean,
      storeId: string = ctx.storeA.id
    ): Promise<{ id: string; key: string }> {
      const row = await owner.export.create({
        data: {
          storeId,
          requestedBy: ctx.adminA.id,
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          status,
          error: ErrorCodes.EXPORT_FAILED,
          completedAt: new Date(Date.now() - settledAgoMs),
          expiresAt: new Date(Date.now() + DAY)
        }
      })
      const key = StorageKeys.export(storeId, row.id, 'customers-2026-11-01.csv')
      await storage.put(key, Buffer.from('personal data'), 'text/csv')
      keys.push(key)
      if (withKey) await owner.export.update({ where: { id: row.id }, data: { key } })
      return { id: row.id, key }
    }

    it('deletes the file of a failed export that no row names, and does it again for an expired one', async () => {
      const failed = await leftBehind(ExportStatus.FAILED, 2 * HOUR, false)
      const expired = await leftBehind(ExportStatus.EXPIRED, 3 * HOUR, false)
      const report = await cleaner.run()
      expect(report.swept).toBeGreaterThanOrEqual(2)
      expect(await storage.head(failed.key)).toBeNull()
      expect(await storage.head(expired.key)).toBeNull()
    })

    it('deletes the file a row still names, whatever its age, and clears the key', async () => {
      const old = await leftBehind(ExportStatus.FAILED, 90 * DAY, true)
      await cleaner.run()
      expect(await storage.head(old.key)).toBeNull()
      expect((await owner.export.findUniqueOrThrow({ where: { id: old.id } })).key).toBeNull()
    })

    it('leaves alone an export that settled a moment ago, and one with no key that settled long ago', async () => {
      const fresh = await leftBehind(ExportStatus.FAILED, 60_000, false)
      const stale = await leftBehind(ExportStatus.FAILED, 30 * DAY, false)
      await cleaner.run()
      expect(await storage.head(fresh.key)).not.toBeNull()
      expect(await storage.head(stale.key)).not.toBeNull()
    })

    it('leaves the file of a ready export alone', async () => {
      const view = await request(ApiRoutes.customers.export)
      await made(view.id)
      const row = await owner.export.findUniqueOrThrow({ where: { id: view.id } })
      await cleaner.run()
      expect(await storage.head(row.key ?? '')).not.toBeNull()
    })

    it('tries again on the next run when the bucket refuses, counts it, and keeps the key of the row', async () => {
      const stuck = await leftBehind(ExportStatus.FAILED, 2 * HOUR, false)
      discardFailedInc.mockClear()
      const realDelete = storage.delete.bind(storage)
      const spy = jest.spyOn(storage, 'delete').mockImplementation(async key => {
        if (key === stuck.key) throw new Error('bucket refused')
        await realDelete(key)
      })
      await cleaner.run()
      spy.mockRestore()

      expect(await storage.head(stuck.key)).not.toBeNull()
      expect(discardFailedInc).toHaveBeenCalledWith({ stage: ExportDiscardStages.SWEEP })
      // The row now says the file is there, so it is found however old it gets
      expect((await owner.export.findUniqueOrThrow({ where: { id: stuck.id } })).key).toBe(
        stuck.key
      )

      await cleaner.run()
      expect(await storage.head(stuck.key)).toBeNull()
      expect((await owner.export.findUniqueOrThrow({ where: { id: stuck.id } })).key).toBeNull()
    })

    it('reaches a file with no key even when a hundred rows keep a key the bucket refuses to delete', async () => {
      const prefixOfStuck = `stores/${ctx.storeA.id}/exports/stuck-${randomUUID()}/`
      const stuckKeys: string[] = []
      for (let index = 0; index < ExportLimits.CLEANUP_BATCH; index += 1) {
        const key = `${prefixOfStuck}${index}.csv`
        stuckKeys.push(key)
        await owner.export.create({
          data: {
            storeId: ctx.storeA.id,
            requestedBy: ctx.adminA.id,
            type: ExportTypes.CUSTOMERS,
            format: ExportFormats.CSV,
            status: ExportStatus.FAILED,
            key,
            completedAt: new Date(Date.now() - 2 * HOUR),
            expiresAt: new Date(Date.now() + DAY)
          }
        })
      }
      const lost = await leftBehind(ExportStatus.FAILED, 2 * HOUR, false)
      const realDelete = storage.delete.bind(storage)
      const spy = jest.spyOn(storage, 'delete').mockImplementation(async key => {
        if (stuckKeys.includes(key)) throw new Error('bucket refused')
        await realDelete(key)
      })
      await cleaner.run()
      spy.mockRestore()
      expect(await storage.head(lost.key)).toBeNull()
      await owner.export.deleteMany({ where: { key: { in: stuckKeys } } })
    })

    it('sweeps the rows of every store, each with its own files', async () => {
      const a = await leftBehind(ExportStatus.FAILED, 2 * HOUR, false, ctx.storeA.id)
      const b = await leftBehind(ExportStatus.FAILED, 2 * HOUR, false, ctx.storeB.id)
      await cleaner.run()
      expect(await storage.head(a.key)).toBeNull()
      expect(await storage.head(b.key)).toBeNull()
    })

    it('never shows the key of a failed export in its view', async () => {
      const failed = await leftBehind(ExportStatus.FAILED, 2 * HOUR, true)
      const response = await asAdmin().get(ApiRoutes.exports.byId(failed.id))
      expect((response.body as ExportBody).filename).toBeNull()
    })
  })

  it('does not show a conversations export to who lost the permission to see conversations', async () => {
    const row = await owner.export.create({
      data: {
        storeId: ctx.storeA.id,
        requestedBy: ctx.agentA.id,
        type: ExportTypes.CONVERSATIONS,
        format: ExportFormats.CSV,
        status: ExportStatus.READY,
        expiresAt: new Date(Date.now() + 86_400_000)
      }
    })
    const role = await createRole(owner, {
      storeId: ctx.storeA.id,
      permissions: [Permissions.CONVERSATIONS_EXPORT, Permissions.MEDIA_DOWNLOAD_ALL]
    })
    const member = await createActor(owner, app, {
      prefix,
      name: 'export-only',
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      roleId: role.id
    })
    await owner.export.update({ where: { id: row.id }, data: { requestedBy: member.id } })

    const response = await api(app, member, ctx.storeA).get(ApiRoutes.exports.byId(row.id))

    expect(response.status).toBe(NOT_FOUND)
  })

  it('leaves no half of a file at the key when the source fails half way', async () => {
    const key = `stores/${ctx.storeA.id}/exports/${randomUUID()}/half.csv`
    const writer = new CsvExportWriter(storage)

    await expect(
      writer.write(key, {
        columns: ['a'],
        count: () => Promise.resolve(2),
        rows: async function* () {
          yield ['one']
          await Promise.resolve()
          throw new Error('the database went away')
        }
      })
    ).rejects.toThrow('the database went away')

    expect(await storage.head(key)).toBeNull()
  })

  it('leaves the id of a random export a 404', async () => {
    const response = await asAdmin().get(ApiRoutes.exports.byId(randomUUID()))
    expect(response.status).toBe(NOT_FOUND)
  })

  // The permissions of the requester are read when the file is written, not when it was asked for (debt (a) of Step 7.1)
  describe('a requester who changed between the request and the file', () => {
    const STORED_VIEW = [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_VIEW_ALL]

    async function memberWith(name: string, permissions: Permission[]) {
      const role = await createRole(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-${name}`,
        permissions
      })
      const actor = await createActor(owner, app, {
        prefix,
        name,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        roleId: role.id
      })
      return { role, actor }
    }

    async function asked(actor: Actor, path: string): Promise<ExportBody> {
      const response = await api(app, actor, ctx.storeA).get(path)
      expect(response.status).toBe(ACCEPTED)
      return response.body as ExportBody
    }

    // The file was never written and the row says why
    async function cancelled(exportId: string) {
      await expect(generator.generate(ctx.storeA.id, exportId, false)).rejects.toThrow(
        'no longer holds'
      )
      const row = await owner.export.findUniqueOrThrow({ where: { id: exportId } })
      expect(row).toMatchObject({
        status: ExportStatus.FAILED,
        error: ErrorCodes.PERMISSION_DENIED,
        key: null,
        rowCount: null
      })
      // The name the generator gives a file of this kind, today
      const listed = await storage.head(
        StorageKeys.export(
          ctx.storeA.id,
          exportId,
          `${ExportTypes.CONVERSATIONS}-${new Date().toISOString().slice(0, 10)}.csv`
        )
      )
      expect(listed).toBeNull()
    }

    it('cancels the file of a member who lost the permission to export, and writes nothing', async () => {
      const { role, actor } = await memberWith('exp-revoked', [
        ...STORED_VIEW,
        Permissions.CONVERSATIONS_EXPORT
      ])
      const conversation = await createConversationOf(owner, { storeId: ctx.storeA.id })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: 'text that must not leave'
      })
      const exportRow = await asked(actor, ApiRoutes.conversations.export)

      await owner.permission.deleteMany({
        where: { roleId: role.id, name: Permissions.CONVERSATIONS_EXPORT }
      })

      await cancelled(exportRow.id)
    })

    it('cancels the file of a member whose membership was removed or suspended', async () => {
      const removed = await memberWith('exp-removed', [Permissions.CUSTOMERS_EXPORT])
      const suspended = await memberWith('exp-suspended', [Permissions.CUSTOMERS_EXPORT])
      const first = await asked(removed.actor, ApiRoutes.customers.export)
      await owner.membership.deleteMany({
        where: { userId: removed.actor.id, storeId: ctx.storeA.id }
      })
      await expect(generator.generate(ctx.storeA.id, first.id, false)).rejects.toThrow(
        'no longer holds'
      )
      expect(await owner.export.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
        status: ExportStatus.FAILED,
        error: ErrorCodes.PERMISSION_DENIED,
        key: null
      })

      await owner.export.updateMany({
        where: { storeId: ctx.storeA.id, status: ExportStatus.PENDING },
        data: { status: ExportStatus.FAILED }
      })
      const second = await asked(suspended.actor, ApiRoutes.customers.export)
      await owner.membership.updateMany({
        where: { userId: suspended.actor.id, storeId: ctx.storeA.id },
        data: { status: MembershipStatus.SUSPENDED }
      })
      await expect(generator.generate(ctx.storeA.id, second.id, false)).rejects.toThrow(
        'no longer holds'
      )
      expect(await owner.export.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
        status: ExportStatus.FAILED,
        error: ErrorCodes.PERMISSION_DENIED,
        key: null
      })
    })

    it('cancels the file when the role was changed for one without the kind', async () => {
      const { actor } = await memberWith('exp-rolechange', [
        Permissions.ORDERS_VIEW,
        Permissions.ORDERS_EXPORT
      ])
      const exportRow = await asked(actor, ApiRoutes.orders.export)
      const other = await createRole(owner, {
        storeId: ctx.storeA.id,
        name: `${prefix}-exp-viewer-only`,
        permissions: [Permissions.ORDERS_VIEW]
      })
      await owner.membership.updateMany({
        where: { userId: actor.id, storeId: ctx.storeA.id },
        data: { roleId: other.id }
      })

      await expect(generator.generate(ctx.storeA.id, exportRow.id, false)).rejects.toThrow(
        'no longer holds'
      )
      expect(await owner.export.findUniqueOrThrow({ where: { id: exportRow.id } })).toMatchObject({
        status: ExportStatus.FAILED,
        error: ErrorCodes.PERMISSION_DENIED,
        key: null
      })
    })

    it('narrows the conversations file to the view the member holds now: VIEW_ALL lost, the conversation of someone else is out', async () => {
      const { role, actor } = await memberWith('exp-narrowed', [
        ...STORED_VIEW,
        Permissions.CONVERSATIONS_EXPORT
      ])
      const mine = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        assignedTo: actor.id
      })
      const theirs = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        assignedTo: ctx.adminA.id
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: mine.id,
        content: 'my own thread'
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: theirs.id,
        content: 'the thread of another agent'
      })
      const exportRow = await asked(actor, ApiRoutes.conversations.export)
      // Frozen in the row with VIEW_ALL; lost before the file is written
      const frozen = (await owner.export.findUniqueOrThrow({ where: { id: exportRow.id } }))
        .filters as { viewer: { held: string[] } }
      expect(frozen.viewer.held).toContain(Permissions.CONVERSATIONS_VIEW_ALL)
      await owner.permission.deleteMany({
        where: { roleId: role.id, name: Permissions.CONVERSATIONS_VIEW_ALL }
      })

      const file = await made(exportRow.id)

      expect(file).toContain('my own thread')
      expect(file).not.toContain('the thread of another agent')
    })

    it('does not widen the file for a member who was promoted in the gap', async () => {
      const { role, actor } = await memberWith('exp-promoted', [
        Permissions.CONVERSATIONS_VIEW,
        Permissions.CONVERSATIONS_EXPORT
      ])
      const theirs = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        assignedTo: ctx.adminA.id
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: theirs.id,
        content: 'the thread of a colleague'
      })
      const exportRow = await asked(actor, ApiRoutes.conversations.export)
      await owner.permission.create({
        data: { roleId: role.id, name: Permissions.CONVERSATIONS_VIEW_ALL }
      })

      const file = await made(exportRow.id)

      expect(file).not.toContain('the thread of a colleague')
    })

    it('cancels the file of a plugin whose installation is no longer active, and of one that lost its scopes', async () => {
      const installation = await ensurePluginInstallation(owner, {
        storeId: ctx.storeA.id,
        pluginId: `${prefix}-exports-plugin`
      })
      const row = await owner.export.create({
        data: {
          storeId: ctx.storeA.id,
          requestedBy: pluginUserId(installation.id),
          type: ExportTypes.CUSTOMERS,
          format: ExportFormats.CSV,
          filters: {},
          expiresAt: new Date(Date.now() + 86_400_000)
        }
      })
      // Active but with no scope: it holds no permission
      await expect(generator.generate(ctx.storeA.id, row.id, false)).rejects.toThrow(
        'no longer holds'
      )
      await owner.export.update({
        where: { id: row.id },
        data: { status: ExportStatus.PENDING, error: null }
      })
      await owner.pluginInstallation.update({
        where: { id: installation.id },
        data: { scopes: [PluginScopes.EXPORTS_READ], status: PluginInstallationStatus.REVOKED }
      })
      await expect(generator.generate(ctx.storeA.id, row.id, false)).rejects.toThrow(
        'no longer holds'
      )
      expect(await owner.export.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        status: ExportStatus.FAILED,
        error: ErrorCodes.PERMISSION_DENIED,
        key: null
      })
    })

    it('reads what a plugin holds from its ACTIVE installation of the store of the row: status, scopes and store decide', async () => {
      const installation = await ensurePluginInstallation(owner, {
        storeId: ctx.storeA.id,
        pluginId: `${prefix}-exports-plugin-held`
      })
      await owner.pluginInstallation.update({
        where: { id: installation.id },
        data: { scopes: [PluginScopes.EXPORTS_WRITE, PluginScopes.ANALYTICS_READ] }
      })
      const requester = pluginUserId(installation.id)
      const read = (storeId: string) =>
        currentPermissionsOfRequester(
          workerPrisma,
          new JobContext(workerPrisma),
          storeId,
          requester
        )

      expect(await read(ctx.storeA.id)).toEqual(
        expect.arrayContaining([Permissions.ANALYTICS_VIEW, Permissions.ANALYTICS_EXPORT])
      )
      expect(await read(ctx.storeB.id)).toBeNull()
      await owner.pluginInstallation.update({
        where: { id: installation.id },
        data: { status: PluginInstallationStatus.REVOKED }
      })
      expect(await read(ctx.storeA.id)).toBeNull()
    })

    it('reads the permissions of the store of the row: a membership in another store does not count', async () => {
      const { actor } = await memberWith('exp-otherstore', [Permissions.CUSTOMERS_EXPORT])
      const exportRow = await asked(actor, ApiRoutes.customers.export)
      await owner.membership.updateMany({
        where: { userId: actor.id, storeId: ctx.storeA.id },
        data: { storeId: ctx.storeB.id, organizationId: ctx.orgB.id }
      })

      await expect(generator.generate(ctx.storeA.id, exportRow.id, false)).rejects.toThrow(
        'no longer holds'
      )
    })

    it('still makes the file for a requester who holds the permissions now (no regression)', async () => {
      const { actor } = await memberWith('exp-intact', [Permissions.CUSTOMERS_EXPORT])
      const exportRow = await asked(actor, ApiRoutes.customers.export)

      const file = await made(exportRow.id)

      expect(file.startsWith(BOM)).toBe(true)
    })
  })
})
