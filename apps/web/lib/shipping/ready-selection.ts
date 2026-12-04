import type { ReadyBulkResultView, ShipmentRowView, TicketResultView } from '@platform/api-client'
import {
  BulkLabelLimits,
  CarrierMovableStatuses,
  FiscalTicketBatchLimits,
  FiscalTicketOutcomes,
  ReadyBulkOutcomes,
  ShipmentKind,
  ShipmentStatus
} from '@platform/core/domain'

// One selection serves both runs, so it is as large as the smaller of the two takes
export const MAX_TICKED = Math.min(
  BulkLabelLimits.MAX_ORDERS,
  FiscalTicketBatchLimits.MAX_SHIPMENTS
)

// What the person may do with what they tick
export interface TickRights {
  mark: boolean
  print: boolean
}

type Row = Pick<ShipmentRowView, 'kind' | 'status'>

const HAS_LEFT = new Set<string>(CarrierMovableStatuses)

// Only an outbound guide that has not left yet can be marked as picked up; the server decides again
export function canBeMarkedReady(row: Row): boolean {
  return (
    row.kind === String(ShipmentKind.OUTBOUND) &&
    row.status === String(ShipmentStatus.LABEL_CREATED)
  )
}

// A ticket goes inside the parcel of an outbound guide that is ready or has left; the server says which have one to print
export function canHaveTicket(row: Row): boolean {
  return (
    canBeMarkedReady(row) ||
    (row.kind === String(ShipmentKind.OUTBOUND) && HAS_LEFT.has(row.status))
  )
}

export function canBeTicked(row: Row, rights: TickRights): boolean {
  return (rights.mark && canBeMarkedReady(row)) || (rights.print && canHaveTicket(row))
}

// What is ticked and still on the screen and still able to be acted on: a row that moved or was filtered away is not sent
export function tickedRowsOf(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[],
  rights: TickRights
): ShipmentRowView[] {
  return rows.filter(row => ticked.has(row.id) && canBeTicked(row, rights))
}

export function toggleTicked(
  ticked: ReadonlySet<string>,
  id: string,
  rows: readonly ShipmentRowView[],
  rights: TickRights
): ReadonlySet<string> {
  // Only what would be sent counts against the limit: a tick of a row that is gone is forgotten
  const next = new Set(tickedRowsOf(ticked, rows, rights).map(row => row.id))
  if (next.delete(id)) return next
  if (next.size < MAX_TICKED) next.add(id)
  return next
}

// The header box: ticks every shown row that can be acted on, up to the limit, or unticks them all when they already are
export function toggleAllTicked(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[],
  rights: TickRights
): ReadonlySet<string> {
  if (areAllTicked(ticked, rows, rights)) return new Set()
  const eligible = rows.filter(row => canBeTicked(row, rights))
  // The ones still to be marked take the places first
  const toMark = (row: ShipmentRowView): number => (rights.mark && canBeMarkedReady(row) ? 0 : 1)
  const ordered = [...eligible].sort((a, b) => toMark(a) - toMark(b))
  return new Set(ordered.slice(0, MAX_TICKED).map(row => row.id))
}

export function areAllTicked(
  ticked: ReadonlySet<string>,
  rows: readonly ShipmentRowView[],
  rights: TickRights
): boolean {
  const eligible = rows.filter(row => canBeTicked(row, rights))
  const wanted = Math.min(eligible.length, MAX_TICKED)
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

// What stays ticked after a run: the ones that left, to print their tickets, and the ones that failed, to ask them again
export function ticksAfter(results: readonly ReadyBulkResultView[]): ReadonlySet<string> {
  const kept = new Set<string>([
    ReadyBulkOutcomes.UPDATED,
    ReadyBulkOutcomes.ALREADY,
    ReadyBulkOutcomes.FAILED
  ])
  return new Set(
    results.filter(result => kept.has(result.outcome)).map(result => result.shipmentId)
  )
}

export interface LeftOutTicket extends TicketResultView {
  outcome: Exclude<TicketResultView['outcome'], typeof FiscalTicketOutcomes.INCLUDED>
}

const isLeftOut = (result: TicketResultView): result is LeftOutTicket =>
  result.outcome !== FiscalTicketOutcomes.INCLUDED

export function ticketSummaryOf(results: readonly TicketResultView[]): {
  included: number
  // The parcels whose ticket is not in the file, in the order asked
  leftOut: LeftOutTicket[]
} {
  const leftOut = results.filter(isLeftOut)
  return { included: results.length - leftOut.length, leftOut }
}

const WORTH_ASKING_AGAIN = new Set<string>([
  FiscalTicketOutcomes.BATCH_FULL,
  FiscalTicketOutcomes.FILE_UNAVAILABLE
])

// What stays ticked after a print: the parcels left out that another file may take, so they can be asked apart; with none, nothing moves
export function ticksAfterPrint(
  ticked: ReadonlySet<string>,
  results: readonly TicketResultView[] | null
): ReadonlySet<string> {
  const again = (results ?? []).filter(result => WORTH_ASKING_AGAIN.has(result.outcome))
  return again.length === 0 ? ticked : new Set(again.map(result => result.shipmentId))
}
