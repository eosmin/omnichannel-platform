import { Logger } from '@nestjs/common'

import { Permissions } from '@platform/core/auth'
import { AppPaths, DsrSellerResourceTypes } from '@platform/core/domain'
import type {
  DsrAttentionPayload,
  DsrDeadlinePayload,
  DsrManualReviewPayload
} from '@platform/core/events'
import { NotificationTypes } from '@platform/core/notifications'

import { NotificationsEventsListener } from './notifications-events.listener'

const STORE = 'store-1'
const REQUEST = 'request-1'

function build(options: { found?: boolean; fails?: boolean } = {}) {
  const asked: unknown[] = []
  const sent: Record<string, unknown>[] = []
  const prisma = {
    client: {
      dataSubjectRequest: {
        findFirst: (args: unknown) => {
          asked.push(args)
          if (options.fails === true) return Promise.reject(new Error('down'))
          return Promise.resolve(options.found === false ? null : { id: REQUEST })
        }
      }
    }
  }
  const notifications = {
    sendToStore: (input: Record<string, unknown>) => {
      sent.push(input)
      return Promise.resolve()
    }
  }
  const listener = new NotificationsEventsListener(
    prisma as never,
    notifications as never,
    {} as never,
    { inc: jest.fn() } as never,
    {
      inStore: (_id: string, work: () => Promise<unknown>) => work(),
      inOrganization: (_id: string, work: () => Promise<unknown>) => work()
    } as never
  )
  return { listener, asked, sent }
}

const attention: DsrAttentionPayload = {
  storeId: STORE,
  requestId: REQUEST,
  type: 'erasure',
  reason: 'attempts_exhausted'
}
const deadline: DsrDeadlinePayload = {
  storeId: STORE,
  requestId: REQUEST,
  type: 'access',
  daysLeft: 4
}

const verified: DsrManualReviewPayload = { storeId: STORE, requestId: REQUEST }

describe('the notices of the data requests that need the reviewers', () => {
  it('tells the reviewers, and only them, that a verified request waits for review', async () => {
    const { listener, sent, asked } = build()

    await listener.onDsrManualReview(verified)

    expect(JSON.stringify(asked[0])).toContain(STORE)
    expect(sent).toEqual([
      expect.objectContaining({
        storeId: STORE,
        type: NotificationTypes.DSR_MANUAL_REVIEW,
        params: {},
        resourceId: REQUEST,
        requiredPermission: Permissions.CUSTOMERS_DSR_REVIEW
      })
    ])
  })

  it('tells nobody when the verified request is of another store', async () => {
    const { listener, sent } = build({ found: false })
    await listener.onDsrManualReview(verified)
    expect(sent).toEqual([])
  })

  it('tells the people who review data requests, and only them, that a request is close to its deadline', async () => {
    const { listener, sent } = build()

    await listener.onDsrDeadlineApproaching(deadline)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      storeId: STORE,
      type: NotificationTypes.DSR_DEADLINE_APPROACHING,
      params: { days: 4 },
      resourceId: REQUEST,
      requiredPermission: Permissions.CUSTOMERS_DSR_REVIEW
    })
  })

  it('tells them that a request came back to the review queue, and that a person was never told how theirs ended', async () => {
    const { listener, sent } = build()

    await listener.onDsrReturnedToReview(attention)
    await listener.onDsrNoticeFailed({ ...attention, reason: 'mail_failed' })

    expect(sent.map(item => item.type)).toEqual([
      NotificationTypes.DSR_MANUAL_REVIEW,
      NotificationTypes.DSR_NOTICE_FAILED
    ])
    for (const item of sent) expect(item.requiredPermission).toBe(Permissions.CUSTOMERS_DSR_REVIEW)
  })

  it('looks for the request under the store of the event: a request of another store tells nobody', async () => {
    const { listener, sent, asked } = build({ found: false })

    await listener.onDsrNoticeFailed(attention)

    expect(JSON.stringify(asked[0])).toContain(STORE)
    expect(JSON.stringify(asked[0])).toContain(REQUEST)
    expect(sent).toEqual([])
  })

  it('never throws to the bus, and puts no code or address in the text', async () => {
    const broken = build({ fails: true })
    await expect(broken.listener.onDsrReturnedToReview(attention)).resolves.toBeUndefined()
    const { listener, sent } = build()

    await listener.onDsrReturnedToReview({ ...attention, reason: 'subject_changed' })

    expect(JSON.stringify(sent)).not.toContain('subject_changed')
    expect(JSON.stringify(sent)).not.toContain('@')
  })
})

// The alert of day 25 for a request of the ORGANIZATION (the data of a seller: no store)
describe('the day 25 alert of a request of a seller', () => {
  const ORG = 'org-1'
  const payload = { organizationId: ORG, requestId: REQUEST, daysLeft: 4 }

  function buildSeller(
    options: {
      found?: boolean
      members?: { userId: string; storeId: string }[]
      membersByCall?: { userId: string; storeId: string }[][]
    } = {}
  ) {
    const asked: Record<string, unknown>[] = []
    const members: Record<string, unknown>[] = []
    const sent: { userIds: readonly string[]; input: Record<string, unknown> }[] = []
    const prisma = {
      client: {
        dataSubjectRequest: {
          findFirst: (args: Record<string, unknown>) => {
            asked.push(args)
            return Promise.resolve(options.found === false ? null : { id: REQUEST })
          }
        },
        membership: {
          findMany: (args: Record<string, unknown>) => {
            members.push(args)
            return Promise.resolve(
              options.membersByCall?.[members.length - 1] ?? options.members ?? []
            )
          }
        }
      }
    }
    const notifications = {
      sendToUsersOnce: (userIds: readonly string[], input: Record<string, unknown>) => {
        sent.push({ userIds, input })
        return Promise.resolve()
      }
    }
    const listener = new NotificationsEventsListener(
      prisma as never,
      notifications as never,
      {} as never,
      { inc: jest.fn() } as never,
      {
        inStore: (_id: string, work: () => Promise<unknown>) => work(),
        inOrganization: (_id: string, work: () => Promise<unknown>) => work()
      } as never
    )
    return { listener, asked, members, sent }
  }

  it('tells each person who holds BOTH permissions of the seller routes once, in the first store they can act in', async () => {
    const { listener, members, sent } = buildSeller({
      members: [
        { userId: 'u1', storeId: 'a' },
        { userId: 'u1', storeId: 'b' },
        { userId: 'u2', storeId: 'b' }
      ]
    })

    await listener.onDsrSellerDeadlineApproaching(payload)

    const where = JSON.stringify(members[0])
    expect(where).toContain(Permissions.FINANCE_MANAGE_PURCHASES)
    expect(where).toContain(Permissions.CUSTOMERS_DSR_REVIEW)
    expect(where).toContain(ORG)
    expect(sent.map(item => [item.userIds, item.input.storeId])).toEqual([
      [['u1'], 'a'],
      [['u2'], 'b']
    ])
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.DSR_DEADLINE_APPROACHING,
      params: { days: 4 },
      resourceType: DsrSellerResourceTypes.REQUEST,
      resourceId: REQUEST,
      actionPath: AppPaths.finance.dsrSeller
    })
  })

  it('falls back to the reviewers when nobody holds both permissions', async () => {
    const { listener, members, sent } = buildSeller({
      membersByCall: [[], [{ userId: 'u1', storeId: 'a' }]]
    })

    await listener.onDsrSellerDeadlineApproaching(payload)

    expect(members).toHaveLength(2)
    expect(JSON.stringify(members[1])).not.toContain(Permissions.FINANCE_MANAGE_PURCHASES)
    expect(JSON.stringify(members[1])).toContain(Permissions.CUSTOMERS_DSR_REVIEW)
    expect(sent.map(item => [item.userIds, item.input.storeId])).toEqual([[['u1'], 'a']])
  })

  it('logs one error, with ids only, when nobody can be told at all', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    try {
      const { listener, sent } = buildSeller({ membersByCall: [[], []] })

      await listener.onDsrSellerDeadlineApproaching(payload)

      expect(sent).toEqual([])
      expect(error).toHaveBeenCalledTimes(1)
      expect(Object.keys((error.mock.calls[0]?.[0] ?? {}) as object).sort()).toEqual([
        'organizationId',
        'requestId'
      ])
    } finally {
      error.mockRestore()
    }
  })

  it('tells nobody when the request is not of the organization of the event', async () => {
    const { listener, asked, sent } = buildSeller({
      found: false,
      members: [{ userId: 'u1', storeId: 'a' }]
    })

    await listener.onDsrSellerDeadlineApproaching(payload)

    expect(JSON.stringify(asked[0])).toContain(ORG)
    expect(sent).toEqual([])
  })

  it('one person whose notice fails does not leave the next ones untold', async () => {
    const { listener } = buildSeller({
      members: [
        { userId: 'u1', storeId: 'a' },
        { userId: 'u2', storeId: 'a' }
      ]
    })
    const calls: string[] = []
    ;(listener as unknown as { notifications: unknown }).notifications = {
      sendToUsersOnce: (ids: readonly string[]) => {
        calls.push(ids[0] ?? '')
        return ids[0] === 'u1' ? Promise.reject(new Error('down')) : Promise.resolve()
      }
    }

    await listener.onDsrSellerDeadlineApproaching(payload)

    expect(calls).toEqual(['u1', 'u2'])
  })
})
