import { Inject, Injectable } from '@nestjs/common'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { SELLER_INDEX_KEY, type SellerIndexKey } from '@platform/core/compliance'
import { PrismaService } from '@platform/core/database'
import { DsrSellerResourceTypes, type SettleUnreadableSellerBody } from '@platform/core/domain'
import { resourceConflict, resourceNotFound } from '@platform/core/errors'
import { sellerIndexPendingWhere } from '@platform/fiscal/runtime'

import type { Actor } from '../tenancy'

import { inOrganizationTransaction } from './dsr-seller-context'

// The most unreadable sellers one answer lists (the rest is a count): a column full of seals that never open must not make an answer without end
const LIST_CAP = 200

export interface SellerIndexMarkView {
  // The id of the purchase (the same as `purchaseId`): the page of every list of the api names its rows by `id`
  id: string
  purchaseId: string
  failureCode: string
  flaggedAt: string
  // null while nobody decided it
  settledAt: string | null
  settledBy: string | null
  settleReason: string | null
  // false for a decision taken under a key that is no longer the current one (a rotation made it stale): the seller waits for a new decision
  needsDecision: boolean
}

// How complete the blind index of the sellers is, and the sellers that the nightly index cannot read, by id (never by what they hold)
export interface SellerIndexStatusView {
  // The rows still to index, by the name of the key, with the unreadable ones that nobody decided: while this is above zero a request for a
  // seller's data is refused
  pending: number
  // The unreadable sellers: the ones awaiting a decision first, then the decided ones (they stay listed, with who and when)
  data: SellerIndexMarkView[]
  hasMore: boolean
}

// What a person of the organization sees and does about the sellers the nightly index could not read (DSR-seller PR 2a). Settling one is a
// mutation of an immutable record, so it goes through a function of the database that does it by compare-and-swap, only for a row the sweep
// flagged and that is still pending, and the decision keeps who and when. It is also audited, with no data of the seller.
@Injectable()
export class DsrSellerIndexService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(SELLER_INDEX_KEY) private readonly indexKey: SellerIndexKey
  ) {}

  async status(organizationId: string): Promise<SellerIndexStatusView> {
    return inOrganizationTransaction(this.prisma, organizationId, undefined, async tx => {
      const pending = await tx.excludedSubjectPurchase.count({
        where: sellerIndexPendingWhere(organizationId, this.indexKey.id)
      })
      const marks = await tx.excludedSubjectSellerIndexMark.findMany({
        where: {
          organizationId,
          OR: [
            { settledAt: { not: null } },
            {
              purchase: {
                OR: [
                  { sellerDocumentHash: null },
                  { NOT: { sellerDocumentHash: { startsWith: `${this.indexKey.id}:` } } }
                ]
              }
            }
          ]
        },
        // Undecided first (a null date sorts last ascending in Postgres, so the order is explicit), then by id
        orderBy: [{ settledAt: { sort: 'asc', nulls: 'first' } }, { purchaseId: 'asc' }],
        take: LIST_CAP + 1,
        select: {
          purchaseId: true,
          failureCode: true,
          flaggedAt: true,
          settledAt: true,
          settledBy: true,
          settleReason: true,
          settledKeyId: true
        }
      })
      return {
        pending,
        data: marks.slice(0, LIST_CAP).map(mark => ({
          id: mark.purchaseId,
          purchaseId: mark.purchaseId,
          failureCode: mark.failureCode,
          flaggedAt: mark.flaggedAt.toISOString(),
          settledAt: mark.settledAt === null ? null : mark.settledAt.toISOString(),
          settledBy: mark.settledBy,
          settleReason: mark.settleReason,
          needsDecision: mark.settledAt === null || mark.settledKeyId !== this.indexKey.id
        })),
        hasMore: marks.length > LIST_CAP
      }
    })
  }

  // Leaves one unreadable seller out of the count of what is pending. Refused (a 404 for a purchase that is not in the organization, a 409 for
  // one that is not flagged, is already decided or was indexed meanwhile) unless the database says it changed exactly one mark.
  async settle(
    organizationId: string,
    purchaseId: string,
    body: SettleUnreadableSellerBody,
    actor: Actor
  ): Promise<SellerIndexMarkView> {
    const mark = await inOrganizationTransaction(
      this.prisma,
      organizationId,
      actor.userId,
      async tx => {
        const known = await tx.excludedSubjectSellerIndexMark.findFirst({
          where: { organizationId, purchaseId },
          select: { purchaseId: true }
        })
        if (known === null) throw resourceNotFound('unreadable seller')
        const answer = await tx.$queryRaw<{ changed: boolean }[]>`
        SELECT fiscal_settle_unreadable_seller(${organizationId}, ${purchaseId}, ${this.indexKey.id}, ${body.reason}) AS changed`
        if (answer[0]?.changed !== true) {
          throw resourceConflict('the seller is not waiting for a decision')
        }
        return tx.excludedSubjectSellerIndexMark.findFirstOrThrow({
          where: { organizationId, purchaseId },
          select: {
            purchaseId: true,
            failureCode: true,
            flaggedAt: true,
            settledAt: true,
            settledBy: true,
            settleReason: true,
            settledKeyId: true
          }
        })
      }
    )
    this.audit.log({
      action: AuditAction.SELLER_INDEX_UNREADABLE_SETTLED,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: DsrSellerResourceTypes.SELLER_INDEX_MARK,
      resourceId: purchaseId,
      // Who (the actor) and why (a code): nothing of the seller
      metadata: { reason: body.reason },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
    return {
      id: mark.purchaseId,
      purchaseId: mark.purchaseId,
      failureCode: mark.failureCode,
      flaggedAt: mark.flaggedAt.toISOString(),
      settledAt: mark.settledAt === null ? null : mark.settledAt.toISOString(),
      settledBy: mark.settledBy,
      settleReason: mark.settleReason,
      needsDecision: mark.settledAt === null || mark.settledKeyId !== this.indexKey.id
    }
  }
}
