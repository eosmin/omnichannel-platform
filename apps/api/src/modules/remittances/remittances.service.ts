import { Injectable } from '@nestjs/common'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { Permissions } from '@platform/core/auth'
import { JobContext, PrismaService } from '@platform/core/database'
import {
  ageInDays,
  type AddRemittanceLinesBody,
  CodStatus,
  type ConfirmRemittanceBody,
  type CreateRemittanceBody,
  type CursorPage,
  MembershipStatus,
  RemittableCodStatuses,
  RemittanceLimits,
  type RemittanceLineOutcome,
  RemittanceStatus,
  lineWarnings,
  remittanceTotals,
  SettlingOutcomes,
  ShipmentResourceTypes,
  type UpdateRemittanceLineBody,
  type VoidRemittanceBody
} from '@platform/core/domain'
import {
  ErrorCodes,
  HttpStatusCodes,
  PlatformException,
  resourceNotFound
} from '@platform/core/errors'
import { RemittancesService as RemittanceWrites } from '@platform/core/shipping'
import { MediaPurpose } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { encodeCursor } from '../customers/list-cursor'
import type { Actor } from '../tenancy'

import type {
  DecideSurplusBody,
  ListRemittancesQuery,
  ListSurplusHoldsQuery
} from './remittances.schemas'
import {
  type PendingConnectionView,
  type PendingShipmentView,
  REMITTANCE_SELECT,
  type RemittanceDetailView,
  type RemittanceLineView,
  type RemittanceRow,
  type RemittanceTotalsView,
  type RemittanceView,
  remittanceViewOf,
  SURPLUS_HOLD_SELECT,
  type SurplusHoldView,
  surplusHoldViewOf,
  type WrittenOffDifferenceView
} from './remittances.views'

const ORDER = [{ createdAt: 'desc' }, { id: 'desc' }] as const

// The remittances of the store of the request (TDD_17 §4.15, §6): the permission of each route is checked by the controller and
// the store is the one TenantGuard resolved. RemittanceWrites (libs/core/shipping) is the only writer of a remittance and of
// the COD status it gives a shipment; this adds the audit entry of each settlement and the shapes of the answers.
@Injectable()
export class RemittancesApiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobContext,
    private readonly writes: RemittanceWrites,
    private readonly audit: AuditService,
    private readonly storage: StorageService
  ) {}

  async list(storeId: string, query: ListRemittancesQuery): Promise<CursorPage<RemittanceView>> {
    const { cursor, limit } = query
    const rows = await this.prisma.client.codRemittance.findMany({
      where: {
        storeId,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.connectionId === undefined ? {} : { connectionId: query.connectionId }),
        ...(cursor === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } }
              ]
            })
      },
      select: REMITTANCE_SELECT,
      orderBy: [...ORDER],
      take: limit + 1
    })
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const live = await this.draftTotals(
      storeId,
      page.filter(row => row.status === String(RemittanceStatus.DRAFT)).map(row => row.id)
    )
    const last = page.at(-1)
    return {
      data: page.map(row => remittanceViewOf(row, live.get(row.id) ?? storedTotals(row))),
      nextCursor: hasMore && last !== undefined ? encodeCursor(last) : null,
      hasMore
    }
  }

  async get(storeId: string, remittanceId: string): Promise<RemittanceDetailView> {
    const row = await this.rowOf(storeId, remittanceId)
    const lines = await this.prisma.client.codRemittanceLine.findMany({
      where: { storeId, remittanceId },
      orderBy: { position: 'asc' },
      select: {
        id: true,
        position: true,
        guideNumber: true,
        shipmentId: true,
        reportedCents: true,
        reportedFeeCents: true,
        expectedCents: true,
        outcome: true,
        excluded: true,
        note: true,
        shipment: { select: { codAmountCents: true, order: { select: { orderNumber: true } } } }
      }
    })
    // Warnings are for the draft about to be confirmed, read from the guide and the connection as they are now; a settled remittance is a record
    // of what was done and carries none
    const isDraft = row.status === String(RemittanceStatus.DRAFT)
    const connection = isDraft
      ? await this.prisma.client.carrierConnection.findFirst({
          where: { id: row.connectionId, storeId },
          select: { remittanceDeductsFee: true }
        })
      : null
    const deductsFee = connection?.remittanceDeductsFee === true
    const views: RemittanceLineView[] = lines.map(line => ({
      id: line.id,
      position: line.position,
      guideNumber: line.guideNumber,
      shipmentId: line.shipmentId,
      orderNumber: line.shipment?.order.orderNumber ?? null,
      reportedCents: line.reportedCents,
      reportedFeeCents: line.reportedFeeCents,
      expectedCents: line.expectedCents,
      differenceCents: line.expectedCents === null ? null : line.reportedCents - line.expectedCents,
      outcome: line.outcome as RemittanceLineOutcome,
      excluded: line.excluded,
      note: line.note,
      warnings: isDraft
        ? lineWarnings({
            reportedCents: line.reportedCents,
            reportedFeeCents: line.reportedFeeCents,
            grossCents: line.shipment?.codAmountCents ?? null,
            deductsFee
          })
        : []
    }))
    const totals =
      row.status === String(RemittanceStatus.DRAFT)
        ? remittanceTotals(
            lines.map(line => ({
              outcome: line.outcome as RemittanceLineOutcome,
              excluded: line.excluded,
              reportedCents: line.reportedCents,
              reportedFeeCents: line.reportedFeeCents,
              expectedCents: line.expectedCents
            }))
          )
        : storedTotals(row)
    return { ...remittanceViewOf(row, totals), lines: views }
  }

  // What is still owed, per connection (TDD_17 §4.15): every shipment that waits for a remittance or whose last one differed.
  // The list of shipments comes only when one connection is asked for, oldest first and bounded.
  async pending(storeId: string, connectionId?: string): Promise<PendingConnectionView[]> {
    const where = {
      storeId,
      codStatus: { in: [...RemittableCodStatuses] },
      ...(connectionId === undefined ? {} : { connectionId })
    }
    const groups = await this.prisma.client.shipment.groupBy({
      by: ['connectionId'],
      where,
      _count: { _all: true },
      _sum: { codExpectedCents: true, codRemittedCents: true },
      _min: { deliveredAt: true }
    })
    if (groups.length === 0) {
      // A connection that was asked for and owes nothing is a zero, not an empty answer; one that is not the store's is a 404
      if (connectionId === undefined) return []
      const connection = await this.prisma.client.carrierConnection.findFirst({
        where: { id: connectionId, storeId },
        select: { id: true, displayName: true, carrierId: true }
      })
      if (connection === null) throw resourceNotFound('carrier connection')
      return [
        {
          connectionId: connection.id,
          connectionName: connection.displayName,
          carrierId: connection.carrierId,
          count: 0,
          totalOwedCents: 0,
          oldestDeliveredAt: null,
          oldestAgeDays: null,
          shipments: [],
          truncated: false
        }
      ]
    }
    const connections = await this.prisma.client.carrierConnection.findMany({
      where: { storeId, id: { in: groups.map(group => group.connectionId) } },
      select: { id: true, displayName: true, carrierId: true }
    })
    const now = new Date()
    const views: PendingConnectionView[] = groups.map(group => {
      const connection = connections.find(item => item.id === group.connectionId)
      const oldest = group._min.deliveredAt
      return {
        connectionId: group.connectionId,
        connectionName: connection?.displayName ?? '',
        carrierId: connection?.carrierId ?? '',
        count: group._count._all,
        totalOwedCents: (group._sum.codExpectedCents ?? 0) - (group._sum.codRemittedCents ?? 0),
        oldestDeliveredAt: oldest?.toISOString() ?? null,
        oldestAgeDays: oldest === null ? null : ageInDays(oldest, now),
        shipments: [],
        truncated: false
      }
    })
    views.sort(
      (a, b) => b.totalOwedCents - a.totalOwedCents || a.connectionId.localeCompare(b.connectionId)
    )
    if (connectionId === undefined) return views
    const only = views[0]
    if (only === undefined) return views
    const rows = await this.prisma.client.shipment.findMany({
      where,
      select: {
        id: true,
        guideNumber: true,
        codStatus: true,
        codExpectedCents: true,
        codRemittedCents: true,
        deliveredAt: true,
        order: { select: { orderNumber: true } }
      },
      orderBy: [{ deliveredAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      take: RemittanceLimits.PENDING_SHIPMENTS_MAX + 1
    })
    only.truncated = rows.length > RemittanceLimits.PENDING_SHIPMENTS_MAX
    only.shipments = rows
      .slice(0, RemittanceLimits.PENDING_SHIPMENTS_MAX)
      .map((row): PendingShipmentView => {
        const expected = row.codExpectedCents ?? 0
        return {
          shipmentId: row.id,
          orderNumber: row.order.orderNumber,
          guideNumber: row.guideNumber,
          codStatus: row.codStatus as CodStatus,
          expectedCents: expected,
          remittedCents: row.codRemittedCents,
          owedCents: expected - (row.codRemittedCents ?? 0),
          deliveredAt: row.deliveredAt?.toISOString() ?? null,
          ageDays: row.deliveredAt === null ? null : ageInDays(row.deliveredAt, now)
        }
      })
    return views
  }

  async create(
    storeId: string,
    body: CreateRemittanceBody,
    actor: Actor
  ): Promise<RemittanceDetailView> {
    const created = await this.writes.createDraft(storeId, body, refOf(actor))
    return this.get(storeId, created.id)
  }

  async addLines(
    storeId: string,
    remittanceId: string,
    body: AddRemittanceLinesBody
  ): Promise<RemittanceDetailView> {
    await this.writes.addLines(storeId, remittanceId, body)
    return this.get(storeId, remittanceId)
  }

  async updateLine(
    storeId: string,
    remittanceId: string,
    lineId: string,
    patch: UpdateRemittanceLineBody
  ): Promise<RemittanceDetailView> {
    await this.writes.updateLine(storeId, remittanceId, lineId, patch)
    return this.get(storeId, remittanceId)
  }

  // A draft nobody wants goes with the file it was imported from: the file is the evidence of a remittance, and there is none
  async discard(storeId: string, remittanceId: string): Promise<void> {
    // The rows in ONE unit of their own; the bucket is called after it, with no context open (the route is @NoTenantTransaction)
    const key = await this.jobs.forStoreOrJoin(storeId, async () => {
      const draft = await this.prisma.client.codRemittance.findFirst({
        where: { id: remittanceId, storeId },
        select: { sourceMediaId: true }
      })
      await this.writes.discardDraft(storeId, remittanceId)
      if (draft?.sourceMediaId === null || draft === null) return null
      const file = await this.prisma.client.media.findFirst({
        where: { id: draft.sourceMediaId, storeId, purpose: MediaPurpose.REMITTANCE_FILE },
        select: { id: true, key: true }
      })
      if (file === null) return null
      await this.prisma.client.media.deleteMany({ where: { id: file.id, storeId } })
      return file.key
    })
    if (key === null) return
    // A failure leaves a stray object that nothing points to: not worth failing a discard that already happened
    await this.storage.delete(key).catch(() => undefined)
  }

  async confirm(
    storeId: string,
    remittanceId: string,
    body: ConfirmRemittanceBody,
    actor: Actor
  ): Promise<RemittanceDetailView> {
    // Choosing the account of the books the cash goes to is a finance decision: a caller who may only manage remittances does not make it
    if (body.destinationAccountId !== undefined) {
      await this.assertMayMoveMoney(storeId, actor, 'choosing the account of the books')
    }
    const done = await this.writes.confirm(storeId, remittanceId, body, refOf(actor))
    this.record(storeId, AuditAction.REMITTANCE_CONFIRMED, remittanceId, actor, {
      connectionId: done.connectionId,
      settled: done.settled,
      discrepancies: done.discrepancies,
      expectedCents: done.expectedCents,
      reportedCents: done.reportedCents,
      feeCents: done.feeCents
    })
    return this.get(storeId, remittanceId)
  }

  // Writing off a difference moves money in the books (E7): it asks for the permission to move it, on top of managing remittances
  async writeOffDifference(
    storeId: string,
    shipmentId: string,
    actor: Actor
  ): Promise<WrittenOffDifferenceView> {
    await this.assertMayMoveMoney(storeId, actor, 'writing off a difference')
    const done = await this.writes.writeOffDifference(storeId, shipmentId, refOf(actor))
    this.audit.log({
      action: AuditAction.REMITTANCE_DIFFERENCE_WRITTEN_OFF,
      actor: { userId: actor.userId },
      storeId,
      resourceType: ShipmentResourceTypes.SHIPMENT,
      resourceId: shipmentId,
      metadata: { connectionId: done.connectionId, remittanceId: done.remittanceId },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
    return { shipmentId, codStatus: CodStatus.WRITTEN_OFF }
  }

  async listSurplusHolds(
    storeId: string,
    query: ListSurplusHoldsQuery
  ): Promise<{ data: SurplusHoldView[] }> {
    const rows = await this.prisma.client.codSurplusHold.findMany({
      where: { storeId, status: query.status },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: query.limit,
      select: SURPLUS_HOLD_SELECT
    })
    return { data: rows.map(surplusHoldViewOf) }
  }

  // Deciding a surplus moves money in the books (E5b): it asks for remittances:manage (the controller) and, here, for the permission to move money. The
  // decider is the person of the request.
  async decideSurplus(
    storeId: string,
    holdId: string,
    body: DecideSurplusBody,
    actor: Actor
  ): Promise<SurplusHoldView> {
    await this.assertMayMoveMoney(storeId, actor, 'deciding a surplus')
    const done = await this.writes.decideSurplus(
      storeId,
      holdId,
      body.decision,
      body.reason,
      refOf(actor)
    )
    this.record(storeId, AuditAction.REMITTANCE_SURPLUS_DECIDED, done.remittanceId, actor, {
      holdId,
      decision: body.decision,
      reason: body.reason,
      surplusCents: done.surplusCents
    })
    const row = await this.prisma.client.codSurplusHold.findFirst({
      where: { id: holdId, storeId },
      select: SURPLUS_HOLD_SELECT
    })
    if (row === null) throw resourceNotFound('surplus hold')
    return surplusHoldViewOf(row)
  }

  async void(
    storeId: string,
    remittanceId: string,
    actor: Actor,
    body: VoidRemittanceBody
  ): Promise<RemittanceDetailView> {
    const done = await this.writes.void(storeId, remittanceId, refOf(actor), body.reason)
    this.record(storeId, AuditAction.REMITTANCE_VOIDED, remittanceId, actor, {
      connectionId: done.connectionId,
      restored: done.restored,
      ...(body.reason === undefined ? {} : { reason: body.reason })
    })
    return this.get(storeId, remittanceId)
  }

  // ---------------------------------------------------------------------------------------------- support

  private async assertMayMoveMoney(storeId: string, actor: Actor, what: string): Promise<void> {
    const store = await this.prisma.client.store.findUnique({
      where: { id: storeId },
      select: { organizationId: true }
    })
    const allowed =
      store !== null &&
      (await this.prisma.client.membership.count({
        where: {
          userId: actor.userId,
          storeId,
          organizationId: store.organizationId,
          status: MembershipStatus.ACTIVE,
          revokedAt: null,
          role: { permissions: { some: { name: Permissions.FINANCE_MOVE_MONEY } } }
        }
      })) > 0
    if (!allowed) {
      throw new PlatformException(
        ErrorCodes.PERMISSION_DENIED,
        `${what} needs the permission to move money`,
        HttpStatusCodes.FORBIDDEN
      )
    }
  }

  private async rowOf(storeId: string, remittanceId: string): Promise<RemittanceRow> {
    const row = await this.prisma.client.codRemittance.findFirst({
      where: { id: remittanceId, storeId },
      select: REMITTANCE_SELECT
    })
    if (row === null) throw resourceNotFound('remittance')
    return row
  }

  // The live totals of the drafts of a page: only the lines that would settle a shipment count (what confirming writes)
  private async draftTotals(
    storeId: string,
    draftIds: readonly string[]
  ): Promise<Map<string, RemittanceTotalsView>> {
    const totals = new Map<string, RemittanceTotalsView>()
    if (draftIds.length === 0) return totals
    const sums = await this.prisma.client.codRemittanceLine.groupBy({
      by: ['remittanceId'],
      where: {
        storeId,
        remittanceId: { in: [...draftIds] },
        excluded: false,
        outcome: { in: [...SettlingOutcomes] }
      },
      _sum: { expectedCents: true, reportedCents: true, reportedFeeCents: true }
    })
    for (const sum of sums) {
      const expectedCents = Number(sum._sum.expectedCents ?? 0)
      const reportedCents = Number(sum._sum.reportedCents ?? 0)
      totals.set(sum.remittanceId, {
        expectedCents,
        reportedCents,
        feeCents: Number(sum._sum.reportedFeeCents ?? 0),
        differenceCents: reportedCents - expectedCents
      })
    }
    for (const id of draftIds) {
      if (!totals.has(id)) {
        totals.set(id, { expectedCents: 0, reportedCents: 0, feeCents: 0, differenceCents: 0 })
      }
    }
    return totals
  }

  private record(
    storeId: string,
    action: (typeof AuditAction)[keyof typeof AuditAction],
    remittanceId: string,
    actor: Actor,
    metadata: Record<string, unknown>
  ): void {
    this.audit.log({
      action,
      actor: { userId: actor.userId },
      storeId,
      resourceType: ShipmentResourceTypes.REMITTANCE,
      resourceId: remittanceId,
      metadata,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
  }
}

function storedTotals(row: RemittanceRow): RemittanceTotalsView {
  return {
    expectedCents: Number(row.expectedCents),
    reportedCents: Number(row.reportedCents),
    feeCents: Number(row.feeCents),
    differenceCents: Number(row.reportedCents) - Number(row.expectedCents)
  }
}

function refOf(actor: Actor): { type: 'user'; id: string } {
  return { type: 'user', id: actor.userId }
}
