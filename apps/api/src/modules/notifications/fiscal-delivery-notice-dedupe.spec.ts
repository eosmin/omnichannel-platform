import { NotificationLimits, NotificationTypes } from '@platform/core/notifications'

import { NotificationsEventsListener } from './notifications-events.listener'
import { NotificationsService } from './notifications.service'

// The notice of the files not delivered, through the REAL listener and the REAL `sendToUsersOnce`: only the table of notifications is a fake,
// and it answers the `where` of the service the way the database does (store, type, resource, person, unread, newer than the window), so a
// change of the key of the notice (its store, its type or its resource) changes what these specs see.
type Row = {
  userId: string
  storeId: string
  type: string
  resourceId: string
  readAt: Date | null
  createdAt: Date
}

const ORG = 'org-1'
const HOUR = NotificationLimits.DEDUP_WINDOW_MS

function build(managersByStore: Record<string, string[]>) {
  const rows: Row[] = []
  const prisma = {
    currentTenantContext: () => undefined,
    afterCommitStep: async (_client: unknown, step: () => Promise<void>) => step(),
    client: {
      membership: {
        findMany: (args: { where: { storeId?: string } }) => {
          const { storeId } = args.where
          const stores = storeId === undefined ? Object.keys(managersByStore) : [storeId]
          return Promise.resolve(
            stores.flatMap(store =>
              (managersByStore[store] ?? []).map(userId => ({ userId, storeId: store }))
            )
          )
        }
      },
      notification: {
        findMany: (args: {
          where: {
            storeId: string
            type: { in: string[] }
            resourceId: string
            userId: { in: string[] }
            readAt?: null
            createdAt?: { gte: Date }
          }
        }) => {
          const { where } = args
          return Promise.resolve(
            rows.filter(
              row =>
                row.storeId === where.storeId &&
                where.type.in.includes(row.type) &&
                row.resourceId === where.resourceId &&
                where.userId.in.includes(row.userId) &&
                (where.readAt === undefined || row.readAt === null) &&
                (where.createdAt === undefined || row.createdAt >= where.createdAt.gte)
            )
          )
        },
        create: (args: { data: Omit<Row, 'readAt' | 'createdAt'> }) => {
          rows.push({ ...args.data, readAt: null, createdAt: new Date(Date.now()) })
          return Promise.resolve({
            id: `n-${rows.length}`,
            messageKey: 'k',
            actionPath: null,
            createdAt: new Date(Date.now())
          })
        }
      }
    }
  }
  const preferences = {
    loadRecipients: () => Promise.resolve(undefined),
    resolve: () => Promise.resolve({ inApp: false, push: false, sound: false, email: false }),
    settingsOf: () => Promise.resolve({ digestFrequency: 'off' })
  }
  const notifications = new NotificationsService(
    prisma as never,
    { toStoreUser: () => undefined } as never,
    preferences as never,
    { add: () => Promise.resolve(undefined) } as never
  )
  const listener = new NotificationsEventsListener(
    prisma as never,
    notifications,
    {} as never,
    { inc: () => undefined } as never,
    {
      inStore: (_id: string, work: () => Promise<unknown>) => work(),
      inOrganization: (_id: string, work: () => Promise<unknown>) => work()
    } as never
  )
  const notSent = (storeId: string, documentId: string) =>
    listener.onFiscalDeliveryNotSent({
      organizationId: ORG,
      storeId,
      documentId,
      orderId: 'order-1',
      reason: 'no_channel'
    })
  const lines = () => rows.filter(row => row.type === NotificationTypes.FISCAL_DELIVERY_NOT_SENT)
  return { rows, notSent, lines }
}

describe('the notice of the files not delivered, grouped by store', () => {
  let now = 1_800_000_000_000
  beforeEach(() => {
    now = 1_800_000_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('writes one line for every document of a store inside the window, however many are not delivered', async () => {
    const { notSent, lines } = build({ s1: ['u1'] })
    for (const documentId of ['d1', 'd2', 'd3', 'd4']) await notSent('s1', documentId)
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatchObject({ userId: 'u1', storeId: 's1', resourceId: 's1' })
  })

  it('writes one line for each store, and tells each store only its own managers', async () => {
    const { notSent, lines } = build({ s1: ['u1'], s2: ['u2'] })
    await notSent('s1', 'd1')
    await notSent('s2', 'd2')
    await notSent('s2', 'd3')
    expect(lines().map(row => [row.userId, row.storeId])).toEqual([
      ['u1', 's1'],
      ['u2', 's2']
    ])
  })

  it('writes another line once the unread one is older than the window: the reminder', async () => {
    const { notSent, lines } = build({ s1: ['u1'] })
    await notSent('s1', 'd1')
    now += HOUR - 1
    await notSent('s1', 'd2')
    expect(lines()).toHaveLength(1)
    now += 2
    await notSent('s1', 'd3')
    expect(lines()).toHaveLength(2)
  })

  it('writes another line when the person has read the first', async () => {
    const { notSent, lines } = build({ s1: ['u1'] })
    await notSent('s1', 'd1')
    const [first] = lines()
    if (first !== undefined) first.readAt = new Date(now)
    await notSent('s1', 'd2')
    expect(lines()).toHaveLength(2)
  })
})
