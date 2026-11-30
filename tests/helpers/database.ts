import { randomUUID } from 'node:crypto'

import { Redis } from 'ioredis'

import { AuditAction } from '@platform/core/audit'
import {
  connectionUrls,
  createOwnerClient,
  type OwnerClient
} from '@platform/core/database-testing'

import { REDIS_URL } from '../../apps/api/src/testing/test-env'
import { purgeCarrierGuides } from '../builders/carrier-guides'
import { purgeFinance, purgeRemissionNotes } from '../builders/finance'

// Everything a run creates carries this prefix, and cleanUp removes exactly that. Nothing here
// truncates a table or touches a row it did not create, so the suites are safe to run against any
// database (the one of development included) and beside other suites.
export function newRunPrefix(): string {
  return `it-iso-${randomUUID().slice(0, 8)}`
}

// The owner of the database, not platform_app: it sets data up before any user exists and looks at
// rows that, from Step 7.1, no tenant context lets the api see
export function ownerClient(): OwnerClient {
  return createOwnerClient(connectionUrls().owner)
}

// The api caches what it knows about a member and a store, and the generation counters that keep
// those entries honest live for days: a run removes the keys of the ids it created
async function forgetCached(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const redis = new Redis(REDIS_URL)
  try {
    for (const id of ids) {
      for await (const keys of redis.scanStream({ match: `cache:v1:*${id}*`, count: 200 })) {
        if ((keys as string[]).length > 0) await redis.del(...(keys as string[]))
      }
    }
  } finally {
    await redis.quit()
  }
}

export async function cleanUp(owner: OwnerClient, prefix: string): Promise<void> {
  const [users, stores, deleted] = await Promise.all([
    owner.user.findMany({ where: { email: { startsWith: prefix } }, select: { id: true } }),
    owner.store.findMany({
      where: { organization: { slug: { startsWith: prefix } } },
      select: { id: true }
    }),
    // A store the run deleted is gone, but the generation of its cache scope is not: the audit
    // trail still has its id
    owner.auditLog.findMany({
      where: { action: AuditAction.STORE_DELETED, user: { email: { startsWith: prefix } } },
      select: { resourceId: true }
    })
  ])
  await forgetCached([
    ...users.map(row => row.id),
    ...stores.map(row => row.id),
    ...deleted.flatMap(row => (row.resourceId === null ? [] : [row.resourceId]))
  ])
  // The audit log keeps its rows for the users; the owner may clear them, the api never can
  await owner.auditLog.deleteMany({ where: { user: { email: { startsWith: prefix } } } })
  // Stock is not deleted with its product or warehouse either (the foreign keys restrict it), and the ledger is the
  // append-only table: the owner removes what the run wrote before the organization goes
  const ofRun = { store: { organization: { slug: { startsWith: prefix } } } }
  // The lines of a physical count restrict the deletion of their store and product
  await owner.stockCountLine.deleteMany({ where: ofRun })
  // The transfers of the run (their lines go with them): the lines restrict the deletion of stores and products
  await owner.stockTransfer.deleteMany({
    where: { organization: { slug: { startsWith: prefix } } }
  })
  await owner.inventoryMovement.deleteMany({ where: ofRun })
  await owner.inventoryLevel.deleteMany({ where: ofRun })
  await owner.orderItemAllocation.deleteMany({ where: ofRun })
  // The data requests of the run restrict the deletion of their organization (the model has no store row to cascade from)
  await owner.dataSubjectRequest.deleteMany({
    where: { organization: { slug: { startsWith: prefix } } }
  })
  // Shipments and returns restrict the deletion of their order, store and connection, and a return and its return
  // shipment restrict each other: the link is cut first, then the lines, the shipments (their events go with them), the
  // returns and the pickups. The connections and what hangs from them go with their store (cascade).
  // The reception batches point at shipments and returns (their items go with them)
  await owner.returnReceptionBatch.deleteMany({ where: ofRun })
  await owner.orderReturn.updateMany({ where: ofRun, data: { returnShipmentId: null } })
  await owner.orderReturnLine.deleteMany({ where: ofRun })
  // What a remittance cleared (the books' record of each line) restricts its line and its entry, and is append-only even for the owner: the
  // triggers of that table are off for these statements alone
  // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
  await owner.$transaction(async tx => {
    await tx.$executeRawUnsafe('ALTER TABLE cod_remittance_line_settlements DISABLE TRIGGER USER')
    await tx.codRemittanceLineSettlement.deleteMany({
      where: { organization: { slug: { startsWith: prefix } } }
    })
    await tx.$executeRawUnsafe('ALTER TABLE cod_remittance_line_settlements ENABLE TRIGGER USER')
  })
  // The surplus holds of a line restrict it too, and are append-only for everyone: the same way
  // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
  await owner.$transaction(async tx => {
    await tx.$executeRawUnsafe('ALTER TABLE cod_surplus_holds DISABLE TRIGGER USER')
    await tx.codSurplusHold.deleteMany({
      where: { organization: { slug: { startsWith: prefix } } }
    })
    await tx.$executeRawUnsafe('ALTER TABLE cod_surplus_holds ENABLE TRIGGER USER')
  })
  // The lines of a remittance restrict their shipment, and the shipments they settled restrict the remittance
  await owner.codRemittanceLine.deleteMany({ where: ofRun })
  // The ledger of guides restricts the shipment a consume or a refund is about, and is append-only even for the owner
  await purgeCarrierGuides(owner, ofRun)
  // The remission note of a guide (a fiscal document) restricts the deletion of its shipment: the notes of the run go first, by themselves
  // (the books go later, because the remittances that name their accounts are still there)
  await purgeRemissionNotes(owner, prefix)
  await owner.shipment.deleteMany({ where: ofRun })
  await owner.codRemittance.deleteMany({ where: ofRun })
  // A profile is pointed at by the remittances an import made, so it goes after them
  await owner.remittanceImportProfile.deleteMany({ where: ofRun })
  // The books of an organization restrict its deletion, and the journal is append-only even for the owner. They go before the returns:
  // the credit note of a return (a fiscal document) restricts the deletion of the return it is for.
  const organizations = await owner.organization.findMany({
    where: { slug: { startsWith: prefix } },
    select: { id: true }
  })
  await purgeFinance(
    owner,
    organizations.map(row => row.id)
  )
  await owner.orderReturn.deleteMany({ where: ofRun })
  await owner.pickupRequest.deleteMany({ where: ofRun })
  // An order is not deleted with its store (it is kept for the tax window), so the owner removes the
  // ones of the run first
  await owner.order.deleteMany({
    where: { store: { organization: { slug: { startsWith: prefix } } } }
  })
  // Stores, memberships, roles and everything that hangs from an organization go with it (cascade)
  await owner.organization.deleteMany({ where: { slug: { startsWith: prefix } } })
  await owner.user.deleteMany({ where: { email: { startsWith: prefix } } })
}
