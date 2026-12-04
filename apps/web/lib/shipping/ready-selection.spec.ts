import type { ShipmentRowView } from '@platform/api-client'
import {
  FiscalTicketOutcomes,
  ReadyBulkOutcomes,
  ShipmentKind,
  ShipmentStatus
} from '@platform/core/domain'

import {
  areAllTicked,
  canBeMarkedReady,
  canBeTicked,
  canHaveTicket,
  MAX_TICKED,
  readySummaryOf,
  tickedRowsOf,
  ticketSummaryOf,
  ticksAfter,
  ticksAfterPrint,
  toggleAllTicked,
  toggleTicked
} from './ready-selection'

const row = (
  id: string,
  status: string = ShipmentStatus.LABEL_CREATED,
  kind: string = ShipmentKind.OUTBOUND
): ShipmentRowView => ({ id, status, kind }) as ShipmentRowView

const MARK = { mark: true, print: false }
const PRINT = { mark: false, print: true }

describe('ready selection', () => {
  it('offers only outbound guides that have not left', () => {
    expect(canBeMarkedReady(row('a'))).toBe(true)
    expect(canBeMarkedReady(row('b', ShipmentStatus.PICKED_UP))).toBe(false)
    expect(canBeMarkedReady(row('c', ShipmentStatus.LABEL_CREATED, ShipmentKind.RETURN))).toBe(
      false
    )
  })

  it('offers a ticket for an outbound guide that is ready or has left', () => {
    expect(canHaveTicket(row('a'))).toBe(true)
    expect(canHaveTicket(row('b', ShipmentStatus.PICKED_UP))).toBe(true)
    expect(canHaveTicket(row('c', ShipmentStatus.DELIVERED))).toBe(true)
    expect(canHaveTicket(row('d', ShipmentStatus.CANCELLED))).toBe(false)
    expect(canHaveTicket(row('e', ShipmentStatus.CREATING))).toBe(false)
    expect(canHaveTicket(row('f', ShipmentStatus.PICKED_UP, ShipmentKind.RETURN))).toBe(false)
  })

  it('ticks only what one of the rights of the person acts on', () => {
    const gone = row('a', ShipmentStatus.PICKED_UP)
    expect(canBeTicked(gone, MARK)).toBe(false)
    expect(canBeTicked(gone, PRINT)).toBe(true)
    expect(canBeTicked(row('b'), MARK)).toBe(true)
    expect(canBeTicked(row('b'), PRINT)).toBe(true)
    expect(canBeTicked(row('b'), { mark: false, print: false })).toBe(false)
  })

  it('sends only what is ticked, shown and still able to be acted on', () => {
    const rows = [row('a'), row('b', ShipmentStatus.IN_TRANSIT), row('c')]
    const ticked = new Set(['a', 'b', 'gone'])
    expect(tickedRowsOf(ticked, rows, MARK).map(r => r.id)).toEqual(['a'])
    expect(tickedRowsOf(ticked, rows, PRINT).map(r => r.id)).toEqual(['a', 'b'])
  })

  it('ticks and unticks one, never past the limit of a run', () => {
    const rows = Array.from({ length: MAX_TICKED + 1 }, (_, i) => row(String(i)))
    expect([...toggleTicked(new Set(), '0', rows, MARK)]).toEqual(['0'])
    expect([...toggleTicked(new Set(['0']), '0', rows, MARK)]).toEqual([])
    const full = new Set(rows.slice(0, MAX_TICKED).map(r => r.id))
    expect(toggleTicked(full, String(MAX_TICKED), rows, MARK).size).toBe(MAX_TICKED)
  })

  // Ticks of rows a filter took away must not use up the limit
  it('drops the ticks of what is not shown any more when one is ticked', () => {
    const hidden = new Set(Array.from({ length: MAX_TICKED }, (_, i) => `hidden-${i}`))
    expect([...toggleTicked(hidden, 'a', [row('a')], MARK)]).toEqual(['a'])
  })

  it('keeps ticked the ones that left, to print them, and the ones that failed, to ask again', () => {
    expect([
      ...ticksAfter([
        { shipmentId: 'a', outcome: ReadyBulkOutcomes.UPDATED },
        { shipmentId: 'b', outcome: ReadyBulkOutcomes.FAILED },
        { shipmentId: 'c', outcome: ReadyBulkOutcomes.NOT_FOUND },
        { shipmentId: 'd', outcome: ReadyBulkOutcomes.ALREADY },
        { shipmentId: 'e', outcome: ReadyBulkOutcomes.NOT_ELIGIBLE }
      ])
    ]).toEqual(['a', 'b', 'd'])
  })

  it('ticks all that can be acted on up to the limit, and unticks them when all are', () => {
    const rows = Array.from({ length: MAX_TICKED + 5 }, (_, i) => row(String(i)))
    const all = toggleAllTicked(new Set(), rows, MARK)
    expect(all.size).toBe(MAX_TICKED)
    expect(areAllTicked(all, rows, MARK)).toBe(true)
    expect(toggleAllTicked(all, rows, MARK).size).toBe(0)
    const two = [row('a'), row('b', ShipmentStatus.DELIVERED)]
    expect(areAllTicked(new Set(['a']), two, PRINT)).toBe(false)
    expect([...toggleAllTicked(new Set(['a']), two, PRINT)]).toEqual(['a', 'b'])
    expect(areAllTicked(new Set(), [row('x', ShipmentStatus.DELIVERED)], MARK)).toBe(false)
  })

  // The ones to mark come first: a list full of guides that left must not leave them unticked
  it('ticks the guides to mark before the ones that can only be printed, when not all fit', () => {
    const both = { mark: true, print: true }
    const gone = Array.from({ length: MAX_TICKED }, (_, i) =>
      row(`gone-${i}`, ShipmentStatus.DELIVERED)
    )
    const rows = [...gone, row('a'), row('b')]
    const all = toggleAllTicked(new Set(), rows, both)
    expect(all.size).toBe(MAX_TICKED)
    expect([all.has('a'), all.has('b')]).toEqual([true, true])
    expect(areAllTicked(all, rows, both)).toBe(true)
    expect(toggleAllTicked(all, rows, both).size).toBe(0)
  })

  it('leaves ticked after a print only what is worth asking again, when there is any', () => {
    const result = (
      shipmentId: string,
      outcome: (typeof FiscalTicketOutcomes)[keyof typeof FiscalTicketOutcomes]
    ) => ({ shipmentId, outcome, orderNumber: null, documentId: null })
    const ticked = new Set(['a', 'b', 'c', 'd'])
    expect([
      ...ticksAfterPrint(ticked, [
        result('a', FiscalTicketOutcomes.INCLUDED),
        result('b', FiscalTicketOutcomes.BATCH_FULL),
        result('c', FiscalTicketOutcomes.FILE_UNAVAILABLE),
        result('d', FiscalTicketOutcomes.NO_DOCUMENT)
      ])
    ]).toEqual(['b', 'c'])
    expect(ticksAfterPrint(ticked, [result('a', FiscalTicketOutcomes.INCLUDED)])).toBe(ticked)
    expect(ticksAfterPrint(ticked, null)).toBe(ticked)
  })

  it('counts the tickets in the file and keeps apart the parcels with none', () => {
    const result = (
      shipmentId: string,
      outcome: (typeof FiscalTicketOutcomes)[keyof typeof FiscalTicketOutcomes]
    ) => ({
      shipmentId,
      outcome,
      orderNumber: null,
      documentId: null
    })
    const summary = ticketSummaryOf([
      result('a', FiscalTicketOutcomes.NO_DOCUMENT),
      result('b', FiscalTicketOutcomes.INCLUDED),
      result('c', FiscalTicketOutcomes.BATCH_FULL),
      result('d', FiscalTicketOutcomes.SAME_TICKET)
    ])
    // Tickets, not parcels: the second parcel of one order has no paper of its own
    expect(summary.included).toBe(1)
    expect(summary.leftOut.map(line => line.shipmentId)).toEqual(['a', 'c', 'd'])
  })

  it('counts what was marked and keeps apart what needs a look', () => {
    const summary = readySummaryOf([
      { shipmentId: 'a', outcome: ReadyBulkOutcomes.UPDATED },
      { shipmentId: 'b', outcome: ReadyBulkOutcomes.ALREADY },
      { shipmentId: 'c', outcome: ReadyBulkOutcomes.FAILED },
      { shipmentId: 'd', outcome: ReadyBulkOutcomes.NOT_ELIGIBLE }
    ])
    expect(summary).toMatchObject({ updated: 1, already: 1 })
    expect(summary.pending.map(result => result.shipmentId)).toEqual(['c', 'd'])
  })
})
