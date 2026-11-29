import { randomBytes } from 'node:crypto'

import type { OwnerClient } from '@platform/core/database-testing'
import { DAY_MS, DsrStatus, DsrType } from '@platform/core/domain'

// The sentence the isolation suite leaves in the notes of a row: a change through the api would replace it
export const DSR_FIXTURE_NOTE = 'isolation-fixture'

// A data subject request in review, as the intake and the verification leave it, written as the owner. It names no customer and holds no
// address: the cases of the suite only need a row of the store to ask for.
export async function createDataSubjectRequest(
  owner: OwnerClient,
  input: { storeId: string; status?: string; erasureDueAt?: Date }
): Promise<{ id: string }> {
  const store = await owner.store.findUniqueOrThrow({
    where: { id: input.storeId },
    select: { organizationId: true }
  })
  return owner.dataSubjectRequest.create({
    data: {
      organizationId: store.organizationId,
      storeId: input.storeId,
      type: DsrType.ERASURE,
      status: input.status ?? DsrStatus.MANUAL_REVIEW,
      subjectType: 'customer',
      notes: DSR_FIXTURE_NOTE,
      verifiedAt: new Date(),
      deadlineAt: new Date(Date.now() + 30 * DAY_MS),
      ...(input.erasureDueAt === undefined ? {} : { erasureDueAt: input.erasureDueAt })
    },
    select: { id: true }
  })
}

// A request for the data of the seller of a purchase from an excluded subject (DSR-seller PR 2a), as the api leaves it after it is opened: the
// organization's (no store), in review. The hash is unique in each call (one open request per seller), so the suite can make as many as it wants.
export async function createDsrSellerRequest(
  owner: OwnerClient,
  input: { organizationId: string; status?: string; requestedBy?: string; purchaseIds?: string[] }
): Promise<{ id: string }> {
  return owner.dataSubjectRequest.create({
    data: {
      organizationId: input.organizationId,
      storeId: null,
      type: DsrType.EXCLUDED_SUBJECT_SELLER,
      status: input.status ?? DsrStatus.MANUAL_REVIEW,
      subjectType: DsrType.EXCLUDED_SUBJECT_SELLER,
      notes: DSR_FIXTURE_NOTE,
      verifiedAt: new Date(),
      deadlineAt: new Date(Date.now() + 30 * DAY_MS),
      sellerDocumentHash: `s${randomBytes(4).toString('hex')}:${randomBytes(32).toString('hex')}`,
      sellerPurchaseIds: input.purchaseIds ?? [],
      ...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy })
    },
    select: { id: true }
  })
}
