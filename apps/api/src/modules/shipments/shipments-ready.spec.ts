import { AuditAction } from '@platform/core/audit'
import { ReadyBulkOutcomes, ShipmentKind, ShipmentStatus } from '@platform/core/domain'
import { ErrorCodes, HttpStatusCodes, PlatformException } from '@platform/core/errors'

import type { Actor } from '../tenancy'

import { ShipmentsService } from './shipments.service'

const STORE = 'store-1'
const ACTOR = { userId: 'user-1', storeId: STORE } as Actor

const row = (id: string, status: ShipmentStatus, kind = ShipmentKind.OUTBOUND) => ({
  id,
  status,
  kind,
  orderId: `order-${id}`,
  connection: { carrierId: 'c', displayName: 'Carrier' },
  order: { orderNumber: id },
  createdAt: new Date(),
  updatedAt: new Date()
})

function build(rows: Record<string, ReturnType<typeof row>>, options: { downAfter?: number } = {}) {
  let open = 0
  const units: number[] = []
  const jobs = {
    forStoreOrJoin: async (_storeId: string, work: () => Promise<unknown>) => {
      open += 1
      units.push(open)
      if (options.downAfter !== undefined && units.length > options.downAfter) {
        open -= 1
        throw new Error('no connection')
      }
      try {
        return await work()
      } finally {
        open -= 1
      }
    }
  }
  const prisma = {
    client: {
      shipment: {
        findFirst: ({ where }: { where: { id: string; storeId: string } }) => {
          // Row security in miniature: nothing is seen outside a unit of the store
          expect(open).toBe(1)
          expect(where.storeId).toBe(STORE)
          return Promise.resolve(rows[where.id] ?? null)
        }
      }
    }
  }
  const setManualStatus = jest.fn((_s: string, id: string, body: { status: ShipmentStatus }) => {
    const found = rows[id]
    if (found === undefined) throw new Error('unexpected')
    const from = found.status
    found.status = body.status
    return Promise.resolve({ shipmentId: id, orderId: found.orderId, from, to: body.status })
  })
  const audit = { log: jest.fn<void, [{ action: string }]>() }
  const logger = {
    setContext: () => undefined,
    error: jest.fn<void, [Record<string, unknown>, string]>(),
    warn: jest.fn()
  }
  const service = new ShipmentsService(
    prisma as never,
    jobs as never,
    { setManualStatus } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    audit as never,
    logger as never
  )
  return { service, setManualStatus, audit, units, logger }
}

describe('ShipmentsService.markReady', () => {
  it('marks each one as picked up by the very path of a manual change, with one unit and one audit line each', async () => {
    const rows = {
      a: row('a', ShipmentStatus.LABEL_CREATED),
      b: row('b', ShipmentStatus.LABEL_CREATED)
    }
    const { service, setManualStatus, audit, units } = build(rows)
    const answer = await service.markReady(STORE, ['a', 'b'], ACTOR)
    expect(answer.results).toEqual([
      { shipmentId: 'a', outcome: ReadyBulkOutcomes.UPDATED },
      { shipmentId: 'b', outcome: ReadyBulkOutcomes.UPDATED }
    ])
    expect(setManualStatus.mock.calls.map(call => call[2])).toEqual([
      { status: ShipmentStatus.PICKED_UP },
      { status: ShipmentStatus.PICKED_UP }
    ])
    expect(audit.log.mock.calls.map(call => call[0].action)).toEqual([
      AuditAction.SHIPMENT_STATUS_SET_MANUALLY,
      AuditAction.SHIPMENT_STATUS_SET_MANUALLY
    ])
    expect(units).toHaveLength(2)
  })

  it('writes nothing for one that already left, one that cannot, a return and one that is not there', async () => {
    const { service, setManualStatus, audit } = build({
      gone: row('gone', ShipmentStatus.IN_TRANSIT),
      done: row('done', ShipmentStatus.PICKED_UP),
      off: row('off', ShipmentStatus.CANCELLED),
      unsure: row('unsure', ShipmentStatus.REQUIRES_REVIEW),
      back: row('back', ShipmentStatus.LABEL_CREATED, ShipmentKind.RETURN)
    })
    const answer = await service.markReady(
      STORE,
      ['gone', 'done', 'off', 'unsure', 'back', 'other'],
      ACTOR
    )
    expect(answer.results.map(result => result.outcome)).toEqual([
      ReadyBulkOutcomes.ALREADY,
      ReadyBulkOutcomes.ALREADY,
      ReadyBulkOutcomes.NOT_ELIGIBLE,
      ReadyBulkOutcomes.NOT_ELIGIBLE,
      ReadyBulkOutcomes.NOT_ELIGIBLE,
      ReadyBulkOutcomes.NOT_FOUND
    ])
    expect(setManualStatus).not.toHaveBeenCalled()
    expect(audit.log).not.toHaveBeenCalled()
  })

  // Somebody else moved it between the read and the lock
  it('answers from what the shipment holds when the change is refused', async () => {
    const rows = { a: row('a', ShipmentStatus.LABEL_CREATED) }
    const { service, setManualStatus } = build(rows)
    setManualStatus.mockImplementationOnce(() => {
      rows.a.status = ShipmentStatus.PICKED_UP
      throw new PlatformException(
        ErrorCodes.SHIPPING_INVALID_STATUS_TRANSITION,
        'moved',
        HttpStatusCodes.CONFLICT
      )
    })
    const answer = await service.markReady(STORE, ['a'], ACTOR)
    expect(answer.results).toEqual([{ shipmentId: 'a', outcome: ReadyBulkOutcomes.ALREADY }])
  })

  it('reports one that fails and goes on with the rest, without the message of the failure', async () => {
    const { service, setManualStatus, logger } = build({
      a: row('a', ShipmentStatus.LABEL_CREATED),
      b: row('b', ShipmentStatus.LABEL_CREATED)
    })
    setManualStatus.mockImplementationOnce(() => {
      throw new Error('a row of the database with a name in it')
    })
    const answer = await service.markReady(STORE, ['a', 'b'], ACTOR)
    expect(answer.results.map(result => result.outcome)).toEqual([
      ReadyBulkOutcomes.FAILED,
      ReadyBulkOutcomes.UPDATED
    ])
    expect(logger.error.mock.calls.map(call => call[0])).toStrictEqual([
      { err: 'Error', code: undefined, shipmentId: 'a' }
    ])
  })

  // A database that does not answer: going on would keep the request (and the changes) going long after the caller gave up
  it('stops at one it cannot even read again, and answers `failed` for the ones it did not try', async () => {
    const rows = {
      a: row('a', ShipmentStatus.LABEL_CREATED),
      b: row('b', ShipmentStatus.LABEL_CREATED),
      c: row('c', ShipmentStatus.LABEL_CREATED)
    }
    const { service, setManualStatus, units } = build(rows, { downAfter: 0 })
    const answer = await service.markReady(STORE, ['a', 'b', 'c'], ACTOR)
    expect(answer.results.map(result => result.outcome)).toEqual([
      ReadyBulkOutcomes.FAILED,
      ReadyBulkOutcomes.FAILED,
      ReadyBulkOutcomes.FAILED
    ])
    // The change and the read again of the first one, and nothing for the others
    expect(units).toHaveLength(2)
    expect(setManualStatus).not.toHaveBeenCalled()
  })

  it('keeps what it had marked when the database stops answering half-way', async () => {
    const rows = {
      a: row('a', ShipmentStatus.LABEL_CREATED),
      b: row('b', ShipmentStatus.LABEL_CREATED),
      c: row('c', ShipmentStatus.LABEL_CREATED)
    }
    const { service, units } = build(rows, { downAfter: 1 })
    const answer = await service.markReady(STORE, ['a', 'b', 'c'], ACTOR)
    expect(answer.results.map(result => result.outcome)).toEqual([
      ReadyBulkOutcomes.UPDATED,
      ReadyBulkOutcomes.FAILED,
      ReadyBulkOutcomes.FAILED
    ])
    // The first, the second and its read again: the third is not tried
    expect(units).toHaveLength(3)
  })

  it('says in the log which refusal or which database code it was, never its words', async () => {
    const { service, setManualStatus, logger } = build({
      a: row('a', ShipmentStatus.LABEL_CREATED)
    })
    setManualStatus.mockImplementationOnce(() => {
      throw Object.assign(new Error('a name in it'), { code: 'P2034' })
    })
    await service.markReady(STORE, ['a'], ACTOR)
    expect(logger.error.mock.calls.map(call => call[0])).toStrictEqual([
      { err: 'Error', code: 'P2034', shipmentId: 'a' }
    ])
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
