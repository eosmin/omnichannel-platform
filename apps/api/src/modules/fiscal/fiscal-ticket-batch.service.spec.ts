import type { PinoLogger } from 'nestjs-pino'
import { PDFDocument } from 'pdf-lib'

import { AuditAction } from '@platform/core/audit'
import type { AuditService } from '@platform/core/audit-module'
import type { JobContext, PrismaService } from '@platform/core/database'
import {
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEvidenceKind,
  FiscalTicketBatchLimits,
  FiscalTicketOutcomes,
  MediaStatus,
  OrderStatus,
  ShipmentKind,
  ShipmentStatus
} from '@platform/core/domain'
import type { StorageService } from '@platform/core/storage-module'
import type { FiscalEvidenceService } from '@platform/fiscal/runtime'

import type { Actor } from '../tenancy'

import type { FiscalReachService } from './fiscal-reach.service'
import { FiscalTicketBatchService } from './fiscal-ticket-batch.service'

// These pull the env of the platform with them: the service only needs their names
jest.mock('@platform/core/audit-module', () => ({ AuditService: class {} }))
jest.mock('@platform/core/storage-module', () => ({ StorageService: class {} }))
jest.mock('@platform/fiscal/runtime', () => ({ FiscalEvidenceService: class {} }))
jest.mock('./fiscal-reach.service', () => ({ FiscalReachService: class {} }))

const ORG = 'org-1'
const STORE = 'store-1'
const ACTOR: Actor = { userId: 'user-1', storeId: STORE, ipAddress: '10.0.0.1', userAgent: 'ua' }

interface Shipment {
  id: string
  kind?: ShipmentKind
  status?: ShipmentStatus
  orderStatus?: OrderStatus
  orderId?: string
}

interface Doc {
  id: string
  orderId: string
  status?: FiscalDocumentStatus
  replacesDocumentId?: string
  voidClaimKey?: string
}

interface Options {
  shipments?: Shipment[]
  // Newest first, as the query asks for them
  documents?: Doc[]
  reached?: string[]
  // By document: the width of its ticket, or what is wrong with its file
  files?: Record<string, number | 'not_kept' | 'throws' | 'not_clean' | 'no_object' | 'garbage'>
  padding?: number
  // Documents that are not accepted any more when their file is read
  voidedMeanwhile?: string[]
  // Documents whose invalidation or replacement started after they were chosen
  claimedMeanwhile?: string[]
  replacedMeanwhile?: string[]
}

async function ticket(width: number, padding = 0): Promise<Buffer> {
  const doc = await PDFDocument.create()
  doc.addPage([width, 300])
  const bytes = Buffer.from(await doc.save())
  return padding === 0 ? bytes : Buffer.concat([bytes, Buffer.alloc(padding, '\n')])
}

function build(options: Options = {}) {
  const shipments = options.shipments ?? [{ id: 's1' }]
  const documents =
    options.documents ?? shipments.map(s => ({ id: `d-${s.id}`, orderId: `o-${s.id}` }))
  const findShipments = jest.fn().mockResolvedValue(
    shipments.map(s => ({
      id: s.id,
      kind: s.kind ?? ShipmentKind.OUTBOUND,
      status: s.status ?? ShipmentStatus.LABEL_CREATED,
      orderId: s.orderId ?? `o-${s.id}`,
      order: { orderNumber: `N-${s.id}`, status: s.orderStatus ?? OrderStatus.PREPARING }
    }))
  )
  const findDocuments = jest.fn().mockResolvedValue(
    documents.map(d => ({
      status: FiscalDocumentStatus.ACCEPTED,
      replacesDocumentId: null,
      voidClaimKey: null,
      ...d
    }))
  )
  const standing = jest.fn(({ where }: { where: { id: string } }) =>
    Promise.resolve({
      status:
        options.voidedMeanwhile?.includes(where.id) === true
          ? FiscalDocumentStatus.VOIDED
          : FiscalDocumentStatus.ACCEPTED,
      voidClaimKey: options.claimedMeanwhile?.includes(where.id) === true ? 'claim' : null,
      replacedBy:
        options.replacedMeanwhile?.includes(where.id) === true ? [{ id: 'replacement' }] : []
    })
  )
  const fileOf = (documentId: string) => options.files?.[documentId] ?? 227
  const findMedia = jest.fn(({ where }: { where: { fiscalDocumentId: string } }) =>
    Promise.resolve(
      fileOf(where.fiscalDocumentId) === 'not_clean' ? null : { key: where.fiscalDocumentId }
    )
  )
  const keep = jest.fn((_org: string, documentId: string) => {
    const file = fileOf(documentId)
    if (file === 'throws') return Promise.reject(new Error('the bucket is down'))
    return Promise.resolve(file === 'not_kept' ? null : { mediaId: `m-${documentId}` })
  })
  const read = jest.fn(async (key: string) => {
    const file = fileOf(key)
    if (file === 'garbage') return Buffer.from('not a pdf')
    return typeof file === 'number' ? ticket(file, options.padding) : null
  })
  const audit = jest.fn()
  const error = jest.fn()
  const storesInUnit = jest.fn().mockResolvedValue(options.reached ?? [STORE])
  const prisma = {
    client: {
      shipment: { findMany: findShipments },
      fiscalDocument: { findMany: findDocuments, findFirst: standing },
      media: { findFirst: findMedia }
    }
  }
  const jobContext = {
    forStoreOrJoin: (_store: string, work: () => Promise<unknown>) => work(),
    inOrganization: (_org: string, work: () => Promise<unknown>) => work()
  }
  const service = new FiscalTicketBatchService(
    prisma as unknown as PrismaService,
    jobContext as unknown as JobContext,
    { storesInUnit } as unknown as FiscalReachService,
    { keep } as unknown as FiscalEvidenceService,
    { read } as unknown as StorageService,
    { log: audit } as unknown as AuditService,
    { setContext: jest.fn(), error } as unknown as PinoLogger
  )
  const run = (ids: string[] = shipments.map(s => s.id)) => service.batch(ORG, STORE, ids, ACTOR)
  return {
    run,
    standing,
    findShipments,
    findDocuments,
    findMedia,
    keep,
    read,
    audit,
    error,
    storesInUnit
  }
}

async function widthsOf(pdf: string | null): Promise<number[]> {
  if (pdf === null) throw new Error('no file')
  const doc = await PDFDocument.load(Buffer.from(pdf, 'base64'))
  return doc.getPages().map(page => Math.round(page.getWidth()))
}

describe('FiscalTicketBatchService', () => {
  it('puts the tickets in one file in the order asked and audits each document', async () => {
    const t = build({
      shipments: [{ id: 's1' }, { id: 's2' }],
      files: { 'd-s1': 200, 'd-s2': 227 }
    })

    const view = await t.run(['s2', 's1'])

    expect(view.pageCount).toBe(2)
    expect(await widthsOf(view.pdf)).toEqual([227, 200])
    expect(view.results).toEqual([
      { shipmentId: 's2', orderNumber: 'N-s2', outcome: 'included', documentId: 'd-s2' },
      { shipmentId: 's1', orderNumber: 'N-s1', outcome: 'included', documentId: 'd-s1' }
    ])
    expect(t.audit.mock.calls.map(([entry]: [unknown]) => entry)).toEqual(
      ['d-s2', 'd-s1'].map(resourceId => ({
        action: AuditAction.FISCAL_TICKET_BATCHED,
        actor: { userId: 'user-1' },
        organizationId: ORG,
        storeId: STORE,
        resourceType: 'fiscal_document',
        resourceId,
        ipAddress: '10.0.0.1',
        userAgent: 'ua'
      }))
    )
  })

  it('reads only the shipments of the store and the sale documents of their orders, newest first', async () => {
    const t = build()

    await t.run()

    expect(t.findShipments).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['s1'] }, storeId: STORE } })
    )
    expect(t.findDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          storeId: STORE,
          orderId: { in: ['o-s1'] },
          kind: FiscalDocumentKind.SALE
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
      })
    )
    expect(t.keep).toHaveBeenCalledWith(ORG, 'd-s1', FiscalEvidenceKind.REPRESENTATION)
    expect(t.findMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'm-d-s1',
          storeId: STORE,
          fiscalDocumentId: 'd-s1',
          fiscalEvidenceKind: FiscalEvidenceKind.REPRESENTATION,
          status: MediaStatus.CLEAN
        }
      })
    )
    expect(t.read).toHaveBeenCalledWith('d-s1', FiscalTicketBatchLimits.MAX_FILE_BYTES)
  })

  it('answers a shipment the store does not have as not found, and reads no file for it', async () => {
    const t = build({ shipments: [], documents: [] })

    const view = await t.run(['other'])

    expect(view).toEqual({
      pdf: null,
      pageCount: 0,
      results: [
        {
          shipmentId: 'other',
          orderNumber: null,
          outcome: FiscalTicketOutcomes.NOT_FOUND,
          documentId: null
        }
      ]
    })
    expect(t.findDocuments).not.toHaveBeenCalled()
    expect(t.keep).not.toHaveBeenCalled()
    expect(t.audit).not.toHaveBeenCalled()
  })

  it('knows no shipment for who does not read the fiscal documents of the store', async () => {
    const t = build({ reached: ['another-store'] })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.NOT_FOUND)
    expect(t.storesInUnit).toHaveBeenCalledWith(ORG, 'user-1', 'fiscal:view')
    expect(t.findShipments).not.toHaveBeenCalled()
    expect(t.keep).not.toHaveBeenCalled()
  })

  it('prints no ticket for a return', async () => {
    const t = build({ shipments: [{ id: 's1', kind: ShipmentKind.RETURN }] })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.NOT_OUTBOUND)
    expect(t.keep).not.toHaveBeenCalled()
  })

  it('takes the newest accepted document of the order, past a newer one that was not', async () => {
    const t = build({
      documents: [
        { id: 'rejected', orderId: 'o-s1', status: FiscalDocumentStatus.REJECTED },
        { id: 'accepted', orderId: 'o-s1' },
        { id: 'older', orderId: 'o-s1' }
      ]
    })

    const view = await t.run()

    expect(view.results[0]?.documentId).toBe('accepted')
  })

  it('says that a document was not accepted', async () => {
    const t = build({
      documents: [{ id: 'd', orderId: 'o-s1', status: FiscalDocumentStatus.VOIDED }]
    })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.NOT_ACCEPTED)
    expect(t.keep).not.toHaveBeenCalled()
  })

  it.each([ShipmentStatus.CANCELLED, ShipmentStatus.CREATING, ShipmentStatus.FAILED])(
    'prints no ticket for a %s guide, even with an accepted document',
    async status => {
      const t = build({ shipments: [{ id: 's1', status }] })

      const view = await t.run()

      expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.GUIDE_NOT_ACTIVE)
      expect(t.keep).not.toHaveBeenCalled()
    }
  )

  it.each([FiscalDocumentStatus.QUEUED, FiscalDocumentStatus.REJECTED])(
    'does not print an invoice whose replacement is %s',
    async status => {
      const t = build({
        documents: [
          { id: 'new', orderId: 'o-s1', status, replacesDocumentId: 'old' },
          { id: 'old', orderId: 'o-s1' }
        ]
      })

      const view = await t.run()

      expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.BEING_REPLACED)
      expect(t.keep).not.toHaveBeenCalled()
    }
  )

  it.each([FiscalDocumentStatus.VOIDED, FiscalDocumentStatus.ABANDONED])(
    'prints an invoice whose replacement was %s',
    async status => {
      const t = build({
        documents: [
          { id: 'new', orderId: 'o-s1', status, replacesDocumentId: 'old' },
          { id: 'old', orderId: 'o-s1' }
        ],
        files: { old: 227 }
      })

      const view = await t.run()

      expect(view.results[0]).toMatchObject({ outcome: 'included', documentId: 'old' })
    }
  )

  it('leaves out an invoice that stopped being accepted while the file was made', async () => {
    const t = build({ voidedMeanwhile: ['d-s1'] })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.NOT_ACCEPTED)
    expect(view.pdf).toBeNull()
    expect(t.standing).toHaveBeenCalledWith({
      where: { id: 'd-s1', organizationId: ORG },
      select: {
        status: true,
        voidClaimKey: true,
        replacedBy: {
          where: {
            status: { notIn: [FiscalDocumentStatus.VOIDED, FiscalDocumentStatus.ABANDONED] }
          },
          select: { id: true },
          take: 1
        }
      }
    })
    expect(t.audit).not.toHaveBeenCalled()
  })

  it('does not print an invoice whose invalidation is being sent', async () => {
    const t = build({ documents: [{ id: 'd', orderId: 'o-s1', voidClaimKey: 'claim' }] })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.BEING_VOIDED)
    expect(t.keep).not.toHaveBeenCalled()
  })

  it.each([
    ['claimedMeanwhile', FiscalTicketOutcomes.BEING_VOIDED],
    ['replacedMeanwhile', FiscalTicketOutcomes.BEING_REPLACED]
  ] as const)('looks again before reading the file: %s', async (what, expected) => {
    const t = build({ [what]: ['d-s1'] })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(expected)
    expect(view.pdf).toBeNull()
    expect(t.audit).not.toHaveBeenCalled()
  })

  it('reads no more once the time of one request is spent', async () => {
    let now = 1000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const t = build({ shipments: [{ id: 's1' }, { id: 's2' }] })
    t.audit.mockImplementation(() => {
      now += FiscalTicketBatchLimits.MAX_DURATION_MS + 1
    })

    const view = await t.run()

    expect(view.results.map(r => r.outcome)).toEqual([
      FiscalTicketOutcomes.INCLUDED,
      FiscalTicketOutcomes.BATCH_FULL
    ])
    expect(t.keep).toHaveBeenCalledTimes(1)
    jest.restoreAllMocks()
  })

  it('does not count what stays out of the file against what it may weigh', async () => {
    const padding = Math.floor(FiscalTicketBatchLimits.MAX_TOTAL_BYTES * 0.6)
    const t = build({
      shipments: [{ id: 's1' }, { id: 's2' }],
      files: { 'd-s1': 612 },
      padding
    })

    const view = await t.run()

    expect(view.results.map(r => r.outcome)).toEqual([
      FiscalTicketOutcomes.NOT_A_TICKET,
      FiscalTicketOutcomes.INCLUDED
    ])
  })

  it.each([
    [ShipmentStatus.PICKED_UP, OrderStatus.PREPARING, FiscalTicketOutcomes.ORDER_NOT_FOLLOWED],
    [ShipmentStatus.DELIVERED, OrderStatus.CONFIRMED, FiscalTicketOutcomes.ORDER_NOT_FOLLOWED],
    [ShipmentStatus.PICKED_UP, OrderStatus.SHIPPED, FiscalTicketOutcomes.NO_DOCUMENT],
    [ShipmentStatus.LABEL_CREATED, OrderStatus.PREPARING, FiscalTicketOutcomes.NO_DOCUMENT]
  ])(
    'without a document, a %s shipment of a %s order is %s',
    async (status, orderStatus, expected) => {
      const t = build({ shipments: [{ id: 's1', status, orderStatus }], documents: [] })

      const view = await t.run()

      expect(view.results[0]?.outcome).toBe(expected)
    }
  )

  it.each(['not_kept', 'throws', 'not_clean', 'no_object', 'garbage'] as const)(
    'leaves out a ticket whose file is %s and prints the others',
    async wrong => {
      const t = build({ shipments: [{ id: 's1' }, { id: 's2' }], files: { 'd-s1': wrong } })

      const view = await t.run()

      expect(view.results.map(r => r.outcome)).toEqual([
        FiscalTicketOutcomes.FILE_UNAVAILABLE,
        FiscalTicketOutcomes.INCLUDED
      ])
      expect(view.pageCount).toBe(1)
      expect(t.audit).toHaveBeenCalledTimes(1)
      expect(t.error).toHaveBeenCalledTimes(wrong === 'throws' ? 1 : 0)
    }
  )

  it('says that a file drawn for a sheet is not a ticket', async () => {
    const t = build({ files: { 'd-s1': 612 } })

    const view = await t.run()

    expect(view.results[0]?.outcome).toBe(FiscalTicketOutcomes.NOT_A_TICKET)
    expect(view.pdf).toBeNull()
    expect(t.audit).not.toHaveBeenCalled()
  })

  // One paper for two parcels: the second must be said, or it would leave with nothing and counted as served
  it('puts once the document of two shipments of one order, and says which parcel goes without paper', async () => {
    const t = build({
      shipments: [{ id: 's1' }, { id: 's2', orderId: 'o-s1' }],
      documents: [{ id: 'd', orderId: 'o-s1' }]
    })

    const view = await t.run()

    expect(view.results.map(r => [r.outcome, r.documentId])).toEqual([
      [FiscalTicketOutcomes.INCLUDED, 'd'],
      [FiscalTicketOutcomes.SAME_TICKET, 'd']
    ])
    expect(view.pageCount).toBe(1)
    expect(t.keep).toHaveBeenCalledTimes(1)
    expect(t.audit).toHaveBeenCalledTimes(1)
  })

  it('gives two shipments of one order the same reason when their ticket could not go in', async () => {
    const t = build({
      shipments: [{ id: 's1' }, { id: 's2', orderId: 'o-s1' }],
      documents: [{ id: 'd', orderId: 'o-s1' }],
      files: { d: 'not_clean' }
    })

    const view = await t.run()

    expect(view.results.map(r => r.outcome)).toEqual([
      FiscalTicketOutcomes.FILE_UNAVAILABLE,
      FiscalTicketOutcomes.FILE_UNAVAILABLE
    ])
  })

  it('stops at what one file may weigh, and reads no more after it', async () => {
    const padding = Math.floor(FiscalTicketBatchLimits.MAX_TOTAL_BYTES * 0.6)
    const t = build({ shipments: [{ id: 's1' }, { id: 's2' }, { id: 's3' }], padding })

    const view = await t.run()

    expect(view.results.map(r => r.outcome)).toEqual([
      FiscalTicketOutcomes.INCLUDED,
      FiscalTicketOutcomes.BATCH_FULL,
      FiscalTicketOutcomes.BATCH_FULL
    ])
    expect(view.pageCount).toBe(1)
    expect(t.read).toHaveBeenCalledTimes(2)
    expect(t.audit).toHaveBeenCalledTimes(1)
  })
})
