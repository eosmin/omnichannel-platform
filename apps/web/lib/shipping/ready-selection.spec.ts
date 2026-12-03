import type { ShipmentRowView } from '@platform/api-client'
import { ReadyBulkOutcomes, ShipmentKind, ShipmentStatus } from '@platform/core/domain'

import {
  areAllTicked,
  canBeMarkedReady,
  MAX_READY,
  readySelectionOf,
  readySummaryOf,
  ticksAfter,
  toggleAllTicked,
  toggleTicked
} from './ready-selection'

const row = (
  id: string,
  status: string = ShipmentStatus.LABEL_CREATED,
  kind: string = ShipmentKind.OUTBOUND
): ShipmentRowView => ({ id, status, kind }) as ShipmentRowView

describe('ready selection', () => {
  it('offers only outbound guides that have not left', () => {
    expect(canBeMarkedReady(row('a'))).toBe(true)
    expect(canBeMarkedReady(row('b', ShipmentStatus.PICKED_UP))).toBe(false)
    expect(canBeMarkedReady(row('c', ShipmentStatus.LABEL_CREATED, ShipmentKind.RETURN))).toBe(
      false
    )
  })

  it('sends only what is ticked, shown and still able to be marked', () => {
    const rows = [row('a'), row('b', ShipmentStatus.IN_TRANSIT), row('c')]
    expect(readySelectionOf(new Set(['a', 'b', 'gone']), rows).map(r => r.id)).toEqual(['a'])
  })

  it('ticks and unticks one, never past the limit of a run', () => {
    const rows = Array.from({ length: MAX_READY + 1 }, (_, i) => row(String(i)))
    expect([...toggleTicked(new Set(), '0', rows)]).toEqual(['0'])
    expect([...toggleTicked(new Set(['0']), '0', rows)]).toEqual([])
    const full = new Set(rows.slice(0, MAX_READY).map(r => r.id))
    expect(toggleTicked(full, String(MAX_READY), rows).size).toBe(MAX_READY)
  })

  // Ticks of rows a filter took away must not use up the limit
  it('drops the ticks of what is not shown any more when one is ticked', () => {
    const hidden = new Set(Array.from({ length: MAX_READY }, (_, i) => `hidden-${i}`))
    expect([...toggleTicked(hidden, 'a', [row('a')])]).toEqual(['a'])
  })

  it('keeps ticked only the ones that could not be marked, to ask them again', () => {
    expect([
      ...ticksAfter([
        { shipmentId: 'a', outcome: ReadyBulkOutcomes.UPDATED },
        { shipmentId: 'b', outcome: ReadyBulkOutcomes.FAILED },
        { shipmentId: 'c', outcome: ReadyBulkOutcomes.NOT_FOUND }
      ])
    ]).toEqual(['b'])
  })

  it('ticks all that can be marked up to the limit, and unticks them when all are', () => {
    const rows = Array.from({ length: MAX_READY + 5 }, (_, i) => row(String(i)))
    const all = toggleAllTicked(new Set(), rows)
    expect(all.size).toBe(MAX_READY)
    expect(areAllTicked(all, rows)).toBe(true)
    expect(toggleAllTicked(all, rows).size).toBe(0)
    const two = [row('a'), row('b')]
    expect(areAllTicked(new Set(['a']), two)).toBe(false)
    expect([...toggleAllTicked(new Set(['a']), two)]).toEqual(['a', 'b'])
    expect(areAllTicked(new Set(), [row('x', ShipmentStatus.DELIVERED)])).toBe(false)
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
