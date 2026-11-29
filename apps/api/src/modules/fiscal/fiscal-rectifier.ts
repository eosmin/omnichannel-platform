import { Permissions } from '@platform/core/auth'
import type { PrismaTransaction } from '@platform/core/database'
import { ErrorCodes, HttpStatusCodes, PlatformException } from '@platform/core/errors'

import { storesOf } from '../counts/counts.support'

// Rectifying what an exported annex declared is more than capturing it: the person holds the fiscal permission of the documents in EVERY store,
// as the one who takes the annex out does (a declaration is the organization's). Shared by the document of a receipt, the void of a record of a
// purchase from an excluded subject and the invalidation of its invoice
export async function assertRectifier(
  tx: PrismaTransaction,
  organizationId: string,
  userId: string
): Promise<void> {
  const [stores, held] = await Promise.all([
    tx.store.findMany({ where: { organizationId }, select: { id: true } }),
    storesOf(tx, organizationId, userId, Permissions.FISCAL_MANAGE)
  ])
  const reached = new Set(held)
  if (stores.length === 0 || stores.some(store => !reached.has(store.id))) {
    throw new PlatformException(
      ErrorCodes.PERMISSION_DENIED,
      'a rectification of a declared document is for who manages the fiscal documents of every store',
      HttpStatusCodes.FORBIDDEN
    )
  }
}

// The months ("2027-03") of the exports that held something, sorted and once each
export function monthsOf(held: readonly { export: { year: number; month: number } }[]): string[] {
  return [
    ...new Set(
      held.map(item => `${item.export.year}-${String(item.export.month).padStart(2, '0')}`)
    )
  ].sort()
}
