import type { PrismaService, PrismaTransaction } from '@platform/core/database'

// One transaction that holds the organization (and the person) in its context, for the routes of the organization that read and write the
// requests for a seller's data and the marks of the seller index. With the context of the request on (the interceptor opened it, with the
// store of the header, the organization and the person) the work joins it; with it off the work opens its own for the organization the guard
// put in the request, so the policies and the functions of the database (`app_organization_ids()`, `app_user_id()`) read the same context in
// both. The setting is transaction-local, so it never reaches the next client of a pooled connection.
export function inOrganizationTransaction<T>(
  prisma: PrismaService,
  organizationId: string,
  userId: string | undefined,
  fn: (tx: PrismaTransaction) => Promise<T>
): Promise<T> {
  if (prisma.hasTenantContext()) {
    // Joining a context is only safe if it is the one of the organization the guard put in the request: a context of another organization (or
    // none) would make the policies answer for the wrong tenant, so it fails closed here instead of reading or writing there
    if (prisma.currentTenantContext()?.organizationIds.includes(organizationId) !== true) {
      throw new Error('the context of the request does not carry the organization of the guard')
    }
    return prisma.transaction(fn)
  }
  return prisma.tenantTransaction(
    {
      storeIds: [],
      organizationIds: [organizationId],
      ...(userId === undefined ? {} : { userId })
    },
    () => prisma.transaction(fn)
  )
}
