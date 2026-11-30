import { FiscalContingencyAlertKind, FiscalResourceTypes } from '@platform/core/domain'
import type {
  FiscalDocumentRejectedPayload,
  FiscalDocumentStuckPayload
} from '@platform/core/events'
import { NotificationTypes } from '@platform/core/notifications'

import { NotificationsEventsListener } from './notifications-events.listener'

const ORG = 'org-1'
const DOCUMENT = 'document-1'

const rejected: FiscalDocumentRejectedPayload = {
  organizationId: ORG,
  storeId: 'store-1',
  documentId: DOCUMENT,
  orderId: 'order-1',
  reason: 'receiver_incomplete'
}
const stuck: FiscalDocumentStuckPayload = {
  organizationId: ORG,
  storeId: 'store-1',
  documentId: DOCUMENT,
  orderId: 'order-1',
  attempts: 6
}

function build(
  members: { userId: string; storeId: string }[],
  options: { fails?: boolean; documentStore?: string | null } = {}
) {
  const asked: unknown[] = []
  const sent: { users: readonly string[]; input: Record<string, unknown> }[] = []
  const documentStore = options.documentStore === undefined ? 's1' : options.documentStore
  const prisma = {
    client: {
      fiscalDocument: {
        findFirst: () => Promise.resolve(documentStore === null ? null : { storeId: documentStore })
      },
      membership: {
        findMany: (args: unknown) => {
          asked.push(args)
          return options.fails === true
            ? Promise.reject(new Error('down'))
            : Promise.resolve(members)
        }
      }
    }
  }
  const notifications = {
    sendToUsersOnce: (users: readonly string[], input: Record<string, unknown>) => {
      sent.push({ users, input })
      return Promise.resolve()
    }
  }
  const listener = new NotificationsEventsListener(
    prisma as never,
    notifications as never,
    {} as never,
    { inc: () => undefined } as never,
    {
      inStore: (_id: string, work: () => Promise<unknown>) => work(),
      inOrganization: (_id: string, work: () => Promise<unknown>) => work()
    } as never
  )
  return { listener, asked, sent }
}

describe('the notice of a fiscal document that needs a person', () => {
  it('tells whoever manages the fiscal documents of the organization, once each, in the first store they can', async () => {
    const { listener, sent, asked } = build([
      { userId: 'u1', storeId: 's1' },
      { userId: 'u2', storeId: 's1' },
      { userId: 'u1', storeId: 's2' }
    ])
    await listener.onFiscalDocumentRejected(rejected)
    expect(sent.map(item => [item.users, item.input.storeId])).toEqual([
      [['u1'], 's1'],
      [['u2'], 's1']
    ])
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_DOCUMENT_REJECTED,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: DOCUMENT,
      params: {}
    })
    // Only people of the organization who hold the permission to manage the fiscal documents are told
    expect(JSON.stringify(asked[0])).toContain(ORG)
    expect(JSON.stringify(asked[0])).toContain('fiscal:manage')
    // A document is told only to the managers of the store of its sale (HC-128), never to those of another store
    expect(JSON.stringify(asked[0])).toContain('"storeId":"s1"')
  })

  it("tells no one of a document that is not the organization's, and asks no member", async () => {
    const { listener, sent, asked } = build([{ userId: 'u1', storeId: 's1' }], {
      documentStore: null
    })
    await listener.onFiscalEntryMismatch({ organizationId: ORG, documentId: DOCUMENT, count: 1 })
    expect(sent).toEqual([])
    expect(asked).toEqual([])
  })

  it('tells the managers of the store that files could not be given to customers, once for the store and naming no document, receiver or reason', async () => {
    const { listener, sent, asked } = build([
      { userId: 'u1', storeId: 's1' },
      { userId: 'u2', storeId: 's2' }
    ])
    await listener.onFiscalDeliveryNotSent({
      organizationId: ORG,
      storeId: 's1',
      documentId: DOCUMENT,
      orderId: 'order-1',
      reason: 'no_channel'
    })
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_DELIVERY_NOT_SENT,
      resourceType: FiscalResourceTypes.DELIVERY,
      resourceId: 's1',
      params: {}
    })
    // only who manages in that store: the question to the memberships carries the store of the event, never the other stores of the organization
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ where: { organizationId: ORG, storeId: 's1' } })
    expect(JSON.stringify(sent)).not.toContain('no_channel')
    expect(JSON.stringify(sent)).not.toContain(DOCUMENT)
  })

  it('gives the same resource to every document of a burst in a store, so that the notice is one, and another to another store', async () => {
    const { listener, sent, asked } = build([{ userId: 'u1', storeId: 's1' }])
    const event = { organizationId: ORG, orderId: 'order-1', reason: 'no_channel' }
    await listener.onFiscalDeliveryNotSent({ ...event, storeId: 's1', documentId: 'd-1' })
    await listener.onFiscalDeliveryNotSent({ ...event, storeId: 's1', documentId: 'd-2' })
    await listener.onFiscalDeliveryNotSent({ ...event, storeId: 's2', documentId: 'd-3' })
    expect(sent.map(item => item.input.resourceId)).toEqual(['s1', 's1', 's2'])
    // each event asks for the managers of its own store
    expect(
      asked.map(question => (question as { where: { storeId: string } }).where.storeId)
    ).toEqual(['s1', 's1', 's2'])
  })

  it('says a document that ran out of attempts with its own type, and names no receiver, no amount and no reason', async () => {
    const { listener, sent } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalDocumentStuck(stuck)
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_DOCUMENT_STUCK,
      resourceId: DOCUMENT,
      params: {}
    })
    expect(JSON.stringify(sent)).not.toContain('receiver_incomplete')
  })

  it('says a refused document whose window to be sent again is closing with its own type, to the managers of its store', async () => {
    const { listener, sent, asked } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalRetransmitDeadline({
      organizationId: ORG,
      storeId: 's1',
      documentId: DOCUMENT,
      orderId: 'order-1',
      expired: true
    })
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_RETRANSMIT_DEADLINE,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: DOCUMENT,
      params: {}
    })
    expect(JSON.stringify(asked[0])).toContain('fiscal:manage')
  })

  it('says a refused invalidation with a type of its own, so an unread notice of the document never hides it', async () => {
    const { listener, sent } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalVoidRetransmitDeadline({
      organizationId: ORG,
      storeId: 's1',
      documentId: DOCUMENT,
      orderId: 'order-1',
      expired: false
    })
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_VOID_RETRANSMIT_DEADLINE,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: DOCUMENT
    })
    expect(NotificationTypes.FISCAL_VOID_RETRANSMIT_DEADLINE).not.toBe(
      NotificationTypes.FISCAL_RETRANSMIT_DEADLINE
    )
  })

  it('tells the last day to void the remission note of a cancelled guide, with a type of its own', async () => {
    const { listener, sent } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalRemissionVoidDeadline({
      organizationId: ORG,
      storeId: 's1',
      documentId: DOCUMENT,
      orderId: 'order-1',
      shipmentId: 'ship-1',
      deadline: '2026-12-01T17:30:12.000Z'
    })
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_REMISSION_VOID_DEADLINE,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: DOCUMENT,
      params: { date: '2026-12-01 17:30 UTC' }
    })
  })

  it('tells the note of a cancelled guide with no date when the provider could not tell one', async () => {
    const { listener, sent } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalRemissionVoidDeadline({
      organizationId: ORG,
      storeId: 's1',
      documentId: DOCUMENT,
      orderId: 'order-1',
      shipmentId: 'ship-1',
      deadline: null
    })
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_REMISSION_VOID_DEADLINE,
      params: { reason: 'NO_DEADLINE' }
    })
    expect(JSON.stringify(sent[0]?.input.params)).not.toContain('date')
  })

  it('says a document that disagrees with its entry with its own type, and names no amount', async () => {
    const { listener, sent } = build([{ userId: 'u1', storeId: 's1' }])
    await listener.onFiscalEntryMismatch({ organizationId: ORG, documentId: DOCUMENT, count: 3 })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.input).toMatchObject({
      type: NotificationTypes.FISCAL_ENTRY_MISMATCH,
      resourceType: FiscalResourceTypes.DOCUMENT,
      resourceId: DOCUMENT,
      params: {}
    })
    // The count is the check's, not the notice's: the text says no number
    expect(JSON.stringify(sent)).not.toContain('3')
  })

  it('says each alert of a contingency with its own type, about the contingency and not a document', async () => {
    const expected = [
      [FiscalContingencyAlertKind.OPENED_BY_SYSTEM, NotificationTypes.FISCAL_CONTINGENCY_OPENED],
      [
        FiscalContingencyAlertKind.REPORT_FAILED,
        NotificationTypes.FISCAL_CONTINGENCY_REPORT_FAILED
      ],
      [
        FiscalContingencyAlertKind.WINDOW_CLOSING,
        NotificationTypes.FISCAL_CONTINGENCY_WINDOW_CLOSING
      ],
      [
        FiscalContingencyAlertKind.CLOSED_BY_SYSTEM,
        NotificationTypes.FISCAL_CONTINGENCY_CLOSED_BY_SYSTEM
      ],
      [FiscalContingencyAlertKind.RESTORED, NotificationTypes.FISCAL_CONTINGENCY_RESTORED],
      [FiscalContingencyAlertKind.PROBE_HALTED, NotificationTypes.FISCAL_CONTINGENCY_PROBE_HALTED],
      [
        FiscalContingencyAlertKind.TECHNICAL_REPORT_REQUIRED,
        NotificationTypes.FISCAL_CONTINGENCY_TECHNICAL_REPORT
      ],
      [
        FiscalContingencyAlertKind.BATCH_ABANDONED,
        NotificationTypes.FISCAL_CONTINGENCY_BATCH_ABANDONED
      ]
    ] as const
    for (const [kind, type] of expected) {
      const { listener, sent, asked } = build([{ userId: 'u1', storeId: 's1' }])
      await listener.onFiscalContingencyAlert({
        organizationId: ORG,
        contingencyId: 'contingency-1',
        kind
      })
      expect(sent[0]?.input).toMatchObject({
        type,
        resourceType: FiscalResourceTypes.CONTINGENCY,
        resourceId: 'contingency-1',
        params: {}
      })
      expect(JSON.stringify(asked[0])).toContain('fiscal:manage')
    }
  })

  it('tells nobody when nobody can act, and never throws to the bus', async () => {
    const empty = build([])
    await empty.listener.onFiscalDocumentRejected(rejected)
    expect(empty.sent).toEqual([])
    const failing = build([], { fails: true })
    await expect(failing.listener.onFiscalDocumentStuck(stuck)).resolves.toBeUndefined()
    expect(failing.sent).toEqual([])
  })
})
