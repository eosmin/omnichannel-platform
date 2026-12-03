import type { ReadyBulkResultView, ShipmentRowView } from '@platform/api-client'
import {
  BulkLabelLimits,
  ReadyBulkOutcomes,
  ShipmentKind,
  ShipmentStatus
} from '@platform/core/domain'

export const MAX_READY = BulkLabelLimits.MAX_ORDERS

// Only an outbound guide that has not left yet can be marked as picked up; the server decides again
export function canBeMarkedReady(row: Pick<ShipmentRowView, 'kind' | 'status'>): boolean {
  return (
    row.kind === String(ShipmentKind.OUTBOUND) &&
    row.status === String(ShipmentStatus.LABEL_CREATED)
  )
}

// What is ticked and still on the screen and still able to be marked: a row that moved or was filtered away is not sent
export function readySelectionOf(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[]
): ShipmentRowView[] {
  return rows.filter(row => ticked.has(row.id) && canBeMarkedReady(row))
}

export function toggleTicked(
  ticked: ReadonlySet<string>,
  id: string,
  rows: readonly ShipmentRowView[]
): ReadonlySet<string> {
  // Only what would be sent counts against the limit: a tick of a row that is gone is forgotten
  const next = new Set(readySelectionOf(ticked, rows).map(row => row.id))
  if (next.delete(id)) return next
  if (next.size < MAX_READY) next.add(id)
  return next
}

// The header box: ticks every shown row that can be marked, up to the limit, or unticks them all when they already are
export function toggleAllTicked(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[]
): ReadonlySet<string> {
  const eligible = rows.filter(canBeMarkedReady).map(row => row.id)
  return areAllTicked(ticked, rows) ? new Set() : new Set(eligible.slice(0, MAX_READY))
}

export function areAllTicked(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[]
): boolean {
  const eligible = rows.filter(canBeMarkedReady)
  const wanted = Math.min(eligible.length, MAX_READY)
  return wanted > 0 && eligible.filter(row => ticked.has(row.id)).length >= wanted
}

type PendingOutcome = Exclude<
  ReadyBulkResultView['outcome'],
  typeof ReadyBulkOutcomes.UPDATED | typeof ReadyBulkOutcomes.ALREADY
>
export interface PendingResult {
  shipmentId: string
  outcome: PendingOutcome
}

const isPending = (result: ReadyBulkResultView): result is PendingResult =>
  result.outcome !== ReadyBulkOutcomes.UPDATED && result.outcome !== ReadyBulkOutcomes.ALREADY

export interface ReadySummary {
  updated: number
  already: number
  // The ones that were not marked and need a look, in the order asked
  pending: PendingResult[]
}

export function readySummaryOf(results: readonly ReadyBulkResultView[]): ReadySummary {
  const count = (outcome: string): number =>
    results.filter(result => result.outcome === outcome).length
  return {
    updated: count(ReadyBulkOutcomes.UPDATED),
    already: count(ReadyBulkOutcomes.ALREADY),
    pending: results.filter(isPending)
  }
}

// What stays ticked after a run: the ones that failed and can be asked again
export function ticksAfter(results: readonly ReadyBulkResultView[]): ReadonlySet<string> {
  return new Set(
    results
      .filter(result => result.outcome === ReadyBulkOutcomes.FAILED)
      .map(result => result.shipmentId)
  )
}
