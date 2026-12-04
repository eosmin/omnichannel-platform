import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { Permissions } from '@platform/core/auth'
import { JobContext, PrismaService } from '@platform/core/database'
import {
  CarrierMovableStatuses,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEvidenceKind,
  FiscalLimits,
  FiscalResourceTypes,
  FiscalTicketBatchLimits,
  FiscalTicketOutcomes,
  type FiscalTicketOutcome,
  MediaStatus,
  OrderStatus,
  ShipmentKind,
  ShipmentStatus
} from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import { StorageService } from '@platform/core/storage-module'
import { FiscalEvidenceService } from '@platform/fiscal/runtime'

import type { Actor } from '../tenancy'

import { FiscalReachService } from './fiscal-reach.service'
import { TicketAppends, TicketFile } from './fiscal-ticket-file'

export interface FiscalTicketResult {
  shipmentId: string
  orderNumber: string | null
  outcome: FiscalTicketOutcome
  // The accepted document of the order, when there is one
  documentId: string | null
}

export interface FiscalTicketBatchView {
  // The file in base64, or null when no ticket went in. It is made by the request and kept nowhere.
  pdf: string | null
  pageCount: number
  // One for each shipment asked, in the order asked
  results: FiscalTicketResult[]
}

const options = {
  maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
  timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
}

// The statuses of a package that has left the store: those a carrier moves it into, which its order follows
const LEFT = new Set<string>(CarrierMovableStatuses)
// Ready to leave, or gone: the guides that have a package
const WITH_PACKAGE = new Set<string>([ShipmentStatus.LABEL_CREATED, ...CarrierMovableStatuses])
// A replacement in one of these takes no document's place any more
const GIVEN_UP = new Set<string>([FiscalDocumentStatus.VOIDED, FiscalDocumentStatus.ABANDONED])
const NOT_SHIPPED = new Set<string>([
  OrderStatus.PENDING_CONFIRMATION,
  OrderStatus.CONFIRMED,
  OrderStatus.PREPARING
])

// The accepted document of the order of a shipment, or why there is none to print
type Chosen = { documentId: string } | { refusal: FiscalTicketOutcome }

type Asked = Chosen & { shipmentId: string; orderNumber: string | null }

// The tickets of many parcels in one file to print: the pictures of the accepted sale documents of the orders of the shipments of one
// store, as they were archived. Printing delivers nothing: no delivery is written, and one that is pending stays pending. Every shipment
// asked is answered; every document that goes into the file is audited.
@Injectable()
export class FiscalTicketBatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly reach: FiscalReachService,
    private readonly evidence: FiscalEvidenceService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(FiscalTicketBatchService.name)
  }

  async batch(
    organizationId: string,
    storeId: string,
    shipmentIds: readonly string[],
    actor: Actor
  ): Promise<FiscalTicketBatchView> {
    const asked = await this.find(organizationId, storeId, shipmentIds, actor)
    const file = await TicketFile.start()
    // By document: a document of two shipments goes in once
    const done = new Map<string, FiscalTicketOutcome>()
    const results: FiscalTicketResult[] = []
    const started = Date.now()
    let used = 0
    let full = false
    for (const one of asked) {
      const { shipmentId, orderNumber } = one
      if ('refusal' in one) {
        results.push({ shipmentId, orderNumber, outcome: one.refusal, documentId: null })
        continue
      }
      const document = one.documentId
      let outcome = done.get(document)
      if (outcome === undefined) {
        full ||= Date.now() - started > FiscalTicketBatchLimits.MAX_DURATION_MS
        const read = full
          ? FiscalTicketOutcomes.BATCH_FULL
          : await this.read(organizationId, storeId, document)
        if (typeof read === 'string') outcome = read
        else if (used + read.length > FiscalTicketBatchLimits.MAX_TOTAL_BYTES) {
          full = true
          outcome = FiscalTicketOutcomes.BATCH_FULL
        } else {
          outcome = outcomeOf(await file.append(read))
          // Only what is in the file weighs in it
          if (outcome === FiscalTicketOutcomes.INCLUDED) {
            used += read.length
            this.tell(organizationId, document, actor)
          }
        }
        done.set(document, outcome)
      } else if (outcome === FiscalTicketOutcomes.INCLUDED) {
        outcome = FiscalTicketOutcomes.SAME_TICKET
      }
      results.push({ shipmentId, orderNumber, outcome, documentId: document })
    }
    const bytes = await file.bytes()
    return {
      pdf: bytes === null ? null : Buffer.from(bytes).toString('base64'),
      pageCount: file.pageCount,
      results
    }
  }

  // The shipments of the store of the request and the sale documents of their orders. A shipment of another store, or asked by who does
  // not read the fiscal documents of this one, is one that does not exist.
  private async find(
    organizationId: string,
    storeId: string,
    shipmentIds: readonly string[],
    actor: Actor
  ): Promise<Asked[]> {
    const reached = await this.reach.storesInUnit(
      organizationId,
      actor.userId,
      Permissions.FISCAL_VIEW
    )
    const shipments = !reached.includes(storeId)
      ? []
      : await this.jobContext.forStoreOrJoin(storeId, () =>
          this.prisma.client.shipment.findMany({
            where: { id: { in: [...shipmentIds] }, storeId },
            select: {
              id: true,
              kind: true,
              status: true,
              orderId: true,
              order: { select: { orderNumber: true, status: true } }
            }
          })
        )
    const documents =
      shipments.length === 0
        ? []
        : await this.jobContext.inOrganization(
            organizationId,
            () =>
              this.prisma.client.fiscalDocument.findMany({
                where: {
                  organizationId,
                  storeId,
                  orderId: { in: shipments.map(shipment => shipment.orderId) },
                  kind: FiscalDocumentKind.SALE
                },
                select: {
                  id: true,
                  orderId: true,
                  status: true,
                  replacesDocumentId: true,
                  voidClaimKey: true
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
              }),
            options
          )
    return shipmentIds.map(shipmentId => {
      const shipment = shipments.find(row => row.id === shipmentId)
      if (shipment === undefined) {
        return { shipmentId, orderNumber: null, refusal: FiscalTicketOutcomes.NOT_FOUND }
      }
      const orderNumber = shipment.order.orderNumber
      const refuse = (refusal: FiscalTicketOutcome): Asked => ({ shipmentId, orderNumber, refusal })
      if (shipment.kind !== String(ShipmentKind.OUTBOUND)) {
        return refuse(FiscalTicketOutcomes.NOT_OUTBOUND)
      }
      if (!WITH_PACKAGE.has(shipment.status)) return refuse(FiscalTicketOutcomes.GUIDE_NOT_ACTIVE)
      const ofOrder = documents.filter(row => row.orderId === shipment.orderId)
      const accepted = ofOrder.find(row => row.status === String(FiscalDocumentStatus.ACCEPTED))
      if (accepted !== undefined) {
        // An invalidation holds it and its answer is not known: the paper may be of a document that is void
        if (accepted.voidClaimKey !== null) return refuse(FiscalTicketOutcomes.BEING_VOIDED)
        const replaced = ofOrder.some(
          row => row.replacesDocumentId === accepted.id && !GIVEN_UP.has(row.status)
        )
        return replaced
          ? refuse(FiscalTicketOutcomes.BEING_REPLACED)
          : { shipmentId, orderNumber, documentId: accepted.id }
      }
      if (ofOrder.length > 0) return refuse(FiscalTicketOutcomes.NOT_ACCEPTED)
      return refuse(
        LEFT.has(shipment.status) && NOT_SHIPPED.has(shipment.order.status)
          ? FiscalTicketOutcomes.ORDER_NOT_FOLLOWED
          : FiscalTicketOutcomes.NO_DOCUMENT
      )
    })
  }

  // The archived picture of a document, made now if it never was, or why it cannot go in: not to be served (not clean yet, or not to
  // be read), or the document stopped being accepted since it was chosen (the picture of a voided one says nothing of it)
  private async read(
    organizationId: string,
    storeId: string,
    documentId: string
  ): Promise<Buffer | FiscalTicketOutcome> {
    const unavailable = FiscalTicketOutcomes.FILE_UNAVAILABLE
    try {
      const kept = await this.evidence.keep(
        organizationId,
        documentId,
        FiscalEvidenceKind.REPRESENTATION
      )
      if (kept === null) return unavailable
      const changed = await this.changedSince(organizationId, documentId)
      if (changed !== null) return changed
      const file = await this.jobContext.inOrganization(
        organizationId,
        () =>
          this.prisma.client.media.findFirst({
            where: {
              id: kept.mediaId,
              storeId,
              fiscalDocumentId: documentId,
              fiscalEvidenceKind: FiscalEvidenceKind.REPRESENTATION,
              status: MediaStatus.CLEAN
            },
            select: { key: true }
          }),
        options
      )
      if (file === null) return unavailable
      const bytes = await this.storage.read(file.key, FiscalTicketBatchLimits.MAX_FILE_BYTES)
      return bytes ?? unavailable
    } catch (error) {
      this.logger.error({ documentId, err: errorName(error) }, 'a ticket could not be read')
      return unavailable
    }
  }

  // Why a document chosen when the request started is not to be printed any more, or null: the files are read one after another, and
  // the picture of a document that was voided or is being corrected says nothing of it
  private async changedSince(
    organizationId: string,
    documentId: string
  ): Promise<FiscalTicketOutcome | null> {
    const now = await this.jobContext.inOrganization(
      organizationId,
      () =>
        this.prisma.client.fiscalDocument.findFirst({
          where: { id: documentId, organizationId },
          select: {
            status: true,
            voidClaimKey: true,
            replacedBy: {
              where: { status: { notIn: [...GIVEN_UP] } },
              select: { id: true },
              take: 1
            }
          }
        }),
      options
    )
    if (now?.status !== String(FiscalDocumentStatus.ACCEPTED)) {
      return FiscalTicketOutcomes.NOT_ACCEPTED
    }
    if (now.voidClaimKey !== null) return FiscalTicketOutcomes.BEING_VOIDED
    return now.replacedBy.length > 0 ? FiscalTicketOutcomes.BEING_REPLACED : null
  }

  private tell(organizationId: string, documentId: string, actor: Actor): void {
    this.audit.log({
      action: AuditAction.FISCAL_TICKET_BATCHED,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: documentId,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
  }
}

function outcomeOf(
  append: (typeof TicketAppends)[keyof typeof TicketAppends]
): FiscalTicketOutcome {
  if (append === TicketAppends.ADDED) return FiscalTicketOutcomes.INCLUDED
  return append === TicketAppends.SHEET
    ? FiscalTicketOutcomes.NOT_A_TICKET
    : FiscalTicketOutcomes.FILE_UNAVAILABLE
}
