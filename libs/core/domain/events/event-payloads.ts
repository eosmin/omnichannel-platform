import type { BenefitAlertLevelType, GuideBalanceAlertLevelType } from '../carrier-guide-constants'
import type { ErrorCode } from '../errors/error-codes'
import type { FiscalContingencyAlertKind } from '../fiscal-constants'
import type {
  AttentionReason,
  AuthorType,
  BulkLabelJobStatus,
  ChainProblem,
  ChannelId,
  ConversationStatus,
  ConversationStatusReason,
  FinanceEventKind,
  FinancePostingFailureReason,
  FinanceSourceType,
  InventoryMovementType,
  JournalEntryType,
  OrderMessageAlertReason,
  OrderMessageKindType,
  OrderStatus,
  PaymentStatus,
  PickupManualReason,
  ShipmentStatus,
  TransferStatus
} from '../index'

import type { Events } from './event-names'

// Payloads carry identifiers and plain values only: never Prisma entities or Decimal instances,
// so libs/core/events does not depend on the Prisma client and payloads serialize cleanly into
// BullMQ jobs and webhooks. A listener signature is always
// (payload: <Event>Payload) => Promise<void>; a listener that needs the entity loads it by id.

export interface ActorRef {
  type: 'user' | 'system'
  id: string | null
}

export interface MessageReceivedPayload {
  storeId: string
  conversationId: string
  messageId: string
  customerId: string
  channelType: ChannelId
  authorType: AuthorType
  contentPreview: string | null // First 200 chars, for listeners that only need a glance
  receivedAt: string // ISO 8601
  visibility: ConversationVisibility
}

export interface ConversationCreatedPayload {
  storeId: string
  conversationId: string
  customerId: string
  channelType: ChannelId
  firstMessageId: string // Emitted after the first message is persisted, never before
  firstMessageContent: string | null
  visibility: ConversationVisibility
}

export interface ConversationStatusChangedPayload {
  storeId: string
  conversationId: string
  previousStatus: ConversationStatus
  status: ConversationStatus
  assignedTo: string | null
  changedBy: ActorRef
}

// A resolved or archived conversation became open again. `reason` is why the system did it (null when a
// person asked for it). Ids only: who is told is decided when the notification is made.
export interface ConversationReopenedPayload {
  storeId: string
  conversationId: string
  assignedTo: string | null
  reason: ConversationStatusReason | null
  reopenedBy: ActorRef
}

// The team's queue got a conversation nobody owns: routing left it without an owner, or a person gave it up
export interface ConversationUnassignedPayload {
  storeId: string
  conversationId: string
  unassignedBy: ActorRef
}

// Who may see a conversation once the change is made: a hidden one (archived or spam) is for who may
// archive, one with an assignee is for the assignee and who sees all, one without is for who sees
// conversations. It travels in the payload so that whoever broadcasts an event can pick its audience
// from what the transaction decided, without reading the row again.
export interface ConversationVisibility {
  hidden: boolean
  assignedTo: string | null
}

export interface ConversationAssignedPayload {
  storeId: string
  conversationId: string
  assignedTo: string | null
  previousAssignee: string | null
  assignedBy: ActorRef
  visibility: ConversationVisibility
}

// A snooze reached its moment and the sweep of the worker reopened the conversation. Ids only: who
// is told is decided when the notification is made.
export interface ConversationSnoozeExpiredPayload {
  storeId: string
  conversationId: string
  assignedTo: string | null
}

export interface OrderCreatedPayload extends OrderEventPayload {
  customerId: string
  conversationId: string | null
  totalCents: number
  currency: string
  // What the person asked for the summary message: send it, do not, or nothing (the preference `orders.sendSummaryOnCreate` says)
  sendSummary: boolean | null
}

// What every event of an order says: which order, and who did it. Ids and numbers only: no note (the customer's, the
// customer care's or the packing one), no address and no phone ever travels in an event (TDD_17 §8), so the payloads
// of the plugin API, the webhooks and the bridge cannot leak them. `actor.id` is null for a change made by the system.
export interface OrderEventPayload {
  storeId: string
  orderId: string
  orderNumber: string
  actor: ActorRef
}

// What every event of a return says: which return, of which order, and who did it. Ids and numbers only: no note, no address and
// no phone travels in an event (TDD_17 §8). `actor.id` is null for a change made by the system.
export interface ReturnEventPayload extends OrderEventPayload {
  returnId: string
}

// A message about an order that did not go (TDD_17 §4.7): which kind and why. Never the text, the customer or the address.
export interface OrderMessageNotSentPayload extends OrderEventPayload {
  kind: OrderMessageKindType
  reason: OrderMessageAlertReason
}

// What every event of a shipment says: which shipment, of which order and connection, and who did it. Ids and numbers
// only: no address, no phone and no guide number travels in an event (TDD_17 §4.12). `actor.id` is null for a change made by
// the system (a carrier event).
export interface ShipmentEventPayload {
  storeId: string
  shipmentId: string
  orderId: string
  orderNumber: string
  connectionId: string
  actor: ActorRef
}

// A line of the ledger of guides that the books follow: a purchase, or the void of one
export interface CarrierGuidesMovementPayload {
  storeId: string
  connectionId: string
  movementId: string
}

// The guide whose difference was written off, and who did it
export interface RemittanceDifferenceWrittenOffPayload {
  storeId: string
  shipmentId: string
  connectionId: string
  actor: ActorRef
}

// The hold of a surplus that a person decided, and who did it. The decision and the reason are in the hold itself (the books read them there)
export interface RemittanceSurplusDecidedPayload {
  storeId: string
  holdId: string
  // The line the hold is of: the source of its entry in the books
  lineId: string
  remittanceId: string
  actor: ActorRef
}

// A data request the reviewers must look at (Step 7.2-H2b-2): ids and a code only, never an address or a name. `reason` says why it came back
// (a name of `DsrErasureReturnReasons` or of `DsrFailureCodes`)
export interface DsrAttentionPayload {
  storeId: string
  requestId: string
  type: string
  reason: string
}
// Ids only: no name, no address
export interface DsrManualReviewPayload {
  storeId: string
  requestId: string
}
// A request of the organization (no store) close to its legal deadline: ids and a number, never the seller
export interface DsrSellerDeadlinePayload {
  organizationId: string
  requestId: string
  daysLeft: number
}

export interface DsrDeadlinePayload {
  storeId: string
  requestId: string
  type: string
  // Whole days that are left of the legal deadline when it is raised
  daysLeft: number
}

// A remittance of cash collected on delivery that was confirmed or voided (TDD_17 §4.15): the totals are in the remittance, the
// event only says which one and who did it
export interface RemittanceEventPayload {
  storeId: string
  remittanceId: string
  connectionId: string
  actor: ActorRef
}

// A connection whose cash on delivery is overdue (TDD_17 §4.15): ids and numbers only, no guide and no customer
export interface RemittanceOverduePayload {
  storeId: string
  connectionId: string
  // How many shipments are overdue, the days the store allows, and the oldest one's age
  count: number
  overdueAfterDays: number
  oldestAgeDays: number
  // What is still owed on them, in cents of the store currency
  totalOwedCents: number
}

// A webhook the platform turned off after too many failures in a row (TDD_07 §2): ids and the count, never its address
export interface WebhookAutoDisabledPayload {
  storeId: string
  webhookId: string
  consecutiveFailures: number
}

// The webhooks of a plugin were turned off after too many failures in a row (TDD_10 §6.5): which installation and how many
// failures, never the address or the answer that failed
export interface PluginErrorPayload {
  storeId: string
  installationId: string
  pluginId: string
  consecutiveFailures: number
}

export interface ShipmentStatusChangedPayload extends ShipmentEventPayload {
  from: ShipmentStatus
  to: ShipmentStatus
  // The move came from reading an event again after the owner mapped its code (TDD_17 §4.17): nobody outside the team is
  // written to about it, because the package may have arrived days ago
  replay?: boolean
}

// The connection and the normalized code, nothing the carrier wrote (a description can carry a name or an address)
export interface CarrierStatusUnmappedPayload {
  storeId: string
  connectionId: string
  providerCode: string
}

// The balance of prepaid guides of a connection reached its low-balance threshold or zero (TDD_17 §4.18): ids and numbers only
export interface CarrierGuideBalanceAlertPayload {
  storeId: string
  connectionId: string
  level: GuideBalanceAlertLevelType
  // The guides left after the move (zero or below for `empty`)
  balance: number
}

// The refund benefit of a connection got worse in the current period (TDD_17 §4.18): ids and numbers only
export interface CarrierBenefitAlertPayload {
  storeId: string
  connectionId: string
  level: BenefitAlertLevelType
  rateBps: number
  thresholdBps: number
}

// A bulk run of labels (TDD_17 §4.6): ids and counts. What was made of each order is read from the job, never from the event.
export interface BulkLabelsProgressPayload {
  storeId: string
  jobId: string
  requestedBy: string
  done: number
  total: number
  failed: number
}

// A pickup that needs a person: ids, the day and the count, and why. No address, no carrier text.
export interface PickupManualRequiredPayload {
  storeId: string
  pickupId: string
  connectionId: string
  // 'YYYY-MM-DD' in the timezone of the store
  pickupDate: string
  packageCount: number
  reason: PickupManualReason
}

// The cutoff of a pickup day is near: ids, the day, how many guides wait and how long is left
export interface PickupCutoffApproachingPayload {
  storeId: string
  connectionId: string
  // 'YYYY-MM-DD' in the timezone of the store
  pickupDate: string
  waiting: number
  minutesLeft: number
}

export interface BulkLabelsDonePayload {
  storeId: string
  jobId: string
  requestedBy: string
  status: BulkLabelJobStatus
  mergedMediaId: string | null
}

export interface OrderStatusChangedPayload extends OrderEventPayload {
  from: OrderStatus
  to: OrderStatus
  // The "Notify customer" box of a change made by a person: checked, unchecked, or nothing (the `autoSend` of the template of the
  // matching kind says). Always false for a change the order made by following its shipment: the package tells the customer
  notifyCustomer: boolean | null
}

export interface OrderPaymentPayload extends OrderEventPayload {
  from: PaymentStatus
  to: PaymentStatus
}

// A superset of what the cache listener reads (TDD_16 §5).
export interface InventoryMovedPayload {
  // The movement just written: the books post stock adjustments by it (TDD_18 §4.2 E9)
  movementId: string
  storeId: string
  productId: string
  variantId: string | null
  warehouseId: string
  type: InventoryMovementType
  quantity: number
}

// The available stock of a product (all its items, all the warehouses of the store) fell to its threshold or under it
// from above (TDD_16 §4.4): once per downward crossing, re-armed when it goes back above
export interface InventoryLowPayload {
  storeId: string
  productId: string
  available: number
  threshold: number
}

// A count went to review. The count belongs to the organization, so the event names the store of the person who
// submitted it: the notification of an approver is kept in the store where they are told.
export interface CountSubmittedPayload {
  organizationId: string
  storeId: string
  countId: string
  number: string
}

// A transfer between warehouses was dispatched, received (in part or whole) or cancelled (TDD_16 §4.5). Ids and plain
// values only: `storeIds` are the stores whose products travel in it, the ones whose members may see its lines.
export interface TransferChangedPayload {
  organizationId: string
  transferId: string
  number: string
  status: TransferStatus
  fromWarehouseId: string
  toWarehouseId: string
  storeIds: string[]
}

// An entry was posted to the journal of an organization, or one reversed another (TDD_18 §3): ids and the number only, no
// amount and no memo
export interface FinanceEntryPayload {
  organizationId: string
  entryId: string
  number: number
  type: JournalEntryType
  // For a reversal, the entry it reversed
  reversesEntryId: string | null
  actor: ActorRef
}

// A month was closed or reopened (TDD_18 §5): which one and who did it. The reason of a reopen and the hash it froze stay in the period row
export interface FinancePeriodPayload {
  organizationId: string
  periodId: string
  year: number
  month: number
  actor: ActorRef
}

// An automatic entry failed (TDD_18 §6.1): the source, the event of it and a reason code, never an amount
export interface FinancePostingFailedPayload {
  organizationId: string
  sourceType: FinanceSourceType
  sourceId: string
  eventKind: FinanceEventKind
  reason: FinancePostingFailureReason
  attempts: number
}

// The check of the hash chain opened an incident (TDD_18 §11): the organization and the code of what broke, never an entry or an amount
export interface FinanceChainBrokenPayload {
  organizationId: string
  reason: ChainProblem
}

// A fiscal document was accepted: ids only, never the receiver's data
export interface FiscalDocumentAcceptedPayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
}

// A fiscal document was voided: ids only, never the receiver's data
export interface FiscalDocumentVoidedPayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
}

// The files of an accepted document could not be given to its receiver: ids and a reason code (FiscalDeliveryReason), never the receiver's data
export interface FiscalDeliveryNotSentPayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
  reason: string
}

// A fiscal document was refused (TDD_18 §8.3): ids and a reason code, never the receiver's data
export interface FiscalDocumentRejectedPayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
  reason: string
}

// The window to correct and send again a refused document is closing or over: ids and whether it is over (D14)
export interface FiscalRetransmitDeadlinePayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
  expired: boolean
}

// A guide was cancelled and its remission note is still accepted: ids and the last instant a person can void the note (ISO 8601), or null
export interface FiscalRemissionVoidDeadlinePayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
  shipmentId: string
  // Null when the provider cannot tell it: the notice then says no date
  deadline: string | null
}

// The daily check found sale documents that disagree with their entry (Step 4B.8b-2b): the organization, the first of them and how many,
// never an amount or the receiver's data
// The sellers the nightly index could not read and that nobody has settled: how many, never who
export interface SellerIndexUnreadablePayload {
  organizationId: string
  count: number
}

export interface FiscalEntryMismatchPayload {
  organizationId: string
  documentId: string
  count: number
}

// A fiscal document ran out of attempts while it was waiting for the provider (Step 4B.7b-2): ids and the count, never the receiver's data
export interface FiscalDocumentStuckPayload {
  organizationId: string
  storeId: string
  documentId: string
  // Null for the document of a purchase from an excluded subject: it has a store (where it was issued) and no order
  orderId: string | null
  attempts: number
}

// A contingency needs a person (Step 4B.7c-7): ids and the kind, never a document, a reason text or an authority's answer
export interface FiscalContingencyAlertPayload {
  organizationId: string
  contingencyId: string
  kind: FiscalContingencyAlertKind
}

// A receipt of a purchase order was posted (TDD_18 §3): ids only, no amount and no cost
export interface PurchaseOrderReceivedPayload {
  organizationId: string
  purchaseOrderId: string
  receiptId: string
  supplierId: string
  // The order after this receipt: partially_received or received
  status: string
  actor: ActorRef
}

// The mark of attention of a conversation changed: `reason` is the new one, null when it was taken off.
// Never the note of the agent: no text crosses the bridge, the client reads the row again.
export interface ConversationAttentionChangedPayload {
  storeId: string
  conversationId: string
  reason: AttentionReason | null
  visibility: ConversationVisibility
}

// A conversation was deleted by hand (Q6): ids only, nothing of what it held. `visibility` is the state it had, so that
// only who could see it hears that it left.
export interface ConversationDeletedPayload {
  storeId: string
  conversationId: string
  customerId: string
  visibility: ConversationVisibility
}

export interface ConversationReadPayload {
  storeId: string
  conversationId: string
  userId: string
  visibility: ConversationVisibility
  // Set when a plugin read or unread the conversation: the count it changed is the whole team's, so every screen that may see the
  // conversation hears it, not only the tabs of one person (`userId` is then the author the plugin wrote as, never a person)
  byPlugin?: true
}

// A reply an agent wrote, stored and waiting for its channel. Ids and dates only: the text is read
// through the api, which applies who may see the conversation.
export interface MessageQueuedPayload {
  storeId: string
  conversationId: string
  messageId: string
  // Null for what the platform sends by itself (the away reply of the business hours)
  authorId: string | null
  // The idempotency key the client sent: the optimistic bubble of that client matches by it
  clientMessageId: string | null
  createdAt: string // ISO 8601
  visibility: ConversationVisibility
}

// What happened to a reply after it left the queue: the channel took it (sent), the customer's app
// got it (delivered) or showed it (read). Ids only, like the rest.
export interface MessageStatusPayload {
  storeId: string
  conversationId: string
  messageId: string
  visibility: ConversationVisibility
}

// A message edited or deleted. `internal` is a note: only who may read notes hears of it.
export interface MessageChangedPayload extends MessageStatusPayload {
  internal: boolean
}

export interface MessageFailedPayload extends MessageStatusPayload {
  // Always an ErrorCode: what the provider said stays out of the event, the logs and the row
  errorCode: ErrorCode
}

// An internal note, by its ids: the people who hear of a conversation are not all allowed to read
// notes (MESSAGES_INTERNAL_NOTE), so this is for who may
export interface MessageNoteAddedPayload {
  storeId: string
  conversationId: string
  messageId: string
  // Null for a note a plugin wrote as the system
  authorId: string | null
  createdAt: string
  visibility: ConversationVisibility
}

// One per person mentioned in a note, for that person alone: they were checked to be allowed to
// read the note and to see the conversation
export interface MessageMentionPayload {
  storeId: string
  conversationId: string
  messageId: string
  mentionedUserId: string
  authorId: string
}

export interface CustomerCreatedPayload {
  storeId: string
  customerId: string
}

export interface ProductChangedPayload {
  storeId: string
  productId: string
}

export interface CustomerUpdatedPayload {
  storeId: string
  customerId: string
}

// The merge id is not here: it is what undoes the merge, and whoever hears of it may not undo it
export interface CustomerMergedPayload {
  storeId: string
  survivorId: string
  absorbedId: string
}

export interface CustomerUnmergedPayload {
  storeId: string
  survivorId: string
  absorbedId: string
}

export interface CustomerIdentityLinkedPayload {
  storeId: string
  customerId: string
  identityId: string
  channelType: ChannelId
}

export const ChannelDisconnectedReasons = { USER: 'user', ERROR: 'error' } as const
export type ChannelDisconnectedReason =
  (typeof ChannelDisconnectedReasons)[keyof typeof ChannelDisconnectedReasons]

// The ids are those of the ChannelConnection row (not the provider's connection id)
export interface ChannelConnectedPayload {
  storeId: string
  channelConnectionId: string
  pluginId: ChannelId
}

export interface ChannelDisconnectedPayload {
  storeId: string
  channelConnectionId: string
  pluginId: ChannelId
  // An agent took it down, or its health check failed (the connection may come back by itself)
  reason: ChannelDisconnectedReason
}

// The token of a connection stops working within the warning time (`TokenExpiryLimits.WARN_DAYS`): ids and
// the date, nothing of the token
export interface ChannelTokenExpiringPayload {
  storeId: string
  channelConnectionId: string
  pluginId: ChannelId
  expiresAt: string
}

export interface ChannelHealthRestoredPayload {
  storeId: string
  channelConnectionId: string
  pluginId: ChannelId
}

// Not in the map below: the event is emitted on the bus directly and never written down
export interface CustomerTypingPayload {
  storeId: string
  conversationId: string
}

// An export that settled, ready or failed: ids and the kind only. The file name and the path are read
// from the row when the notification is made, so nothing about the file crosses the bridge.
export interface ExportSettledPayload {
  storeId: string
  exportId: string
  requestedBy: string
  exportType: string
}

// Someone accepted an invitation and is a member now. Ids only; `invitedBy` is who sent the invitation.
export interface MemberJoinedPayload {
  storeId: string
  userId: string
  invitedBy: string
}

// The directory of members, or what a role lets a member do, changed. Ids only: never the list or the
// permissions, each session reads the directory again through the api with its own permissions.
export interface TeamDirectoryChangedPayload {
  storeId: string
  membershipId: string | null
  roleId: string | null
}

// Ids only: a listener that needs the row reads it by id
export interface TagChangedPayload {
  storeId: string
  tagId: string
}

export interface SnippetChangedPayload {
  storeId: string
  snippetId: string
}

// Emitted by PreferencesService only (Settings -> Preferences); the other writers of StoreSettings emit nothing yet
export interface StoreSettingsUpdatedPayload {
  storeId: string
}

// The domain events that are emitted, with the payload of each: DomainEvents.publish takes the name
// and checks the payload against this map

export interface DomainEventPayloads {
  [Events.CHANNEL_CONNECTED]: ChannelConnectedPayload
  [Events.CHANNEL_DISCONNECTED]: ChannelDisconnectedPayload
  [Events.CHANNEL_TOKEN_EXPIRING]: ChannelTokenExpiringPayload
  [Events.CHANNEL_HEALTH_RESTORED]: ChannelHealthRestoredPayload
  [Events.CONVERSATION_CREATED]: ConversationCreatedPayload
  [Events.MESSAGE_RECEIVED]: MessageReceivedPayload
  [Events.CONVERSATION_STATUS_CHANGED]: ConversationStatusChangedPayload
  [Events.CONVERSATION_ASSIGNED]: ConversationAssignedPayload
  [Events.CONVERSATION_SNOOZE_EXPIRED]: ConversationSnoozeExpiredPayload
  [Events.CONVERSATION_REOPENED]: ConversationReopenedPayload
  [Events.CONVERSATION_UNASSIGNED]: ConversationUnassignedPayload
  [Events.MEMBER_JOINED]: MemberJoinedPayload
  [Events.TEAM_DIRECTORY_CHANGED]: TeamDirectoryChangedPayload
  [Events.CONVERSATION_READ]: ConversationReadPayload
  [Events.CONVERSATION_ATTENTION_CHANGED]: ConversationAttentionChangedPayload
  [Events.CONVERSATION_UNREAD]: ConversationReadPayload
  [Events.CONVERSATION_DELETED]: ConversationDeletedPayload
  [Events.MESSAGE_QUEUED]: MessageQueuedPayload
  [Events.MESSAGE_SENT]: MessageStatusPayload
  [Events.MESSAGE_DELIVERED]: MessageStatusPayload
  [Events.MESSAGE_READ]: MessageStatusPayload
  [Events.MESSAGE_FAILED]: MessageFailedPayload
  [Events.MESSAGE_NOTE_ADDED]: MessageNoteAddedPayload
  [Events.MESSAGE_REACTION]: MessageStatusPayload
  [Events.MESSAGE_EDITED]: MessageChangedPayload
  [Events.MESSAGE_DELETED]: MessageChangedPayload
  [Events.MEDIA_PROCESSED]: MessageChangedPayload
  [Events.MEDIA_INFECTED]: MessageChangedPayload
  [Events.MEDIA_UNSCANNABLE]: MessageChangedPayload
  [Events.MEDIA_UNAVAILABLE]: MessageChangedPayload
  [Events.MESSAGE_MENTION]: MessageMentionPayload
  [Events.EXPORT_READY]: ExportSettledPayload
  [Events.EXPORT_FAILED]: ExportSettledPayload
  [Events.CUSTOMER_CREATED]: CustomerCreatedPayload
  [Events.CUSTOMER_UPDATED]: CustomerUpdatedPayload
  [Events.CUSTOMER_MERGED]: CustomerMergedPayload
  [Events.CUSTOMER_UNMERGED]: CustomerUnmergedPayload
  [Events.CUSTOMER_IDENTITY_LINKED]: CustomerIdentityLinkedPayload
  [Events.ORDER_CREATED]: OrderCreatedPayload
  [Events.ORDER_UPDATED]: OrderEventPayload
  [Events.ORDER_CONFIRMED]: OrderEventPayload
  [Events.ORDER_STATUS_CHANGED]: OrderStatusChangedPayload
  [Events.ORDER_SHIPPED]: OrderEventPayload
  [Events.ORDER_DELIVERED]: OrderEventPayload
  [Events.ORDER_CANCELLED]: OrderEventPayload
  [Events.ORDER_PAYMENT_RECORDED]: OrderPaymentPayload
  [Events.ORDER_PAYMENT_STATUS_CHANGED]: OrderPaymentPayload
  [Events.ORDER_PRICE_OVERRIDDEN]: OrderEventPayload
  [Events.ORDER_PRICE_APPROVAL_REQUESTED]: OrderEventPayload
  [Events.ORDER_PRICE_APPROVED]: OrderEventPayload
  [Events.ORDER_PRICE_REJECTED]: OrderEventPayload
  [Events.ORDER_PACKING_NOTE_CHANGED]: OrderEventPayload
  [Events.ORDER_MESSAGE_NOT_SENT]: OrderMessageNotSentPayload
  [Events.RETURN_REQUESTED]: ReturnEventPayload
  [Events.RETURN_APPROVED]: ReturnEventPayload
  [Events.RETURN_IN_TRANSIT]: ReturnEventPayload
  [Events.RETURN_RECEIVED]: ReturnEventPayload
  [Events.RETURN_REFUND_RECORDED]: ReturnEventPayload
  [Events.SHIPMENT_CREATED]: ShipmentEventPayload
  [Events.SHIPMENT_STATUS_CHANGED]: ShipmentStatusChangedPayload
  [Events.SHIPMENT_CANCELLED]: ShipmentEventPayload
  [Events.SHIPMENT_REQUIRES_REVIEW]: ShipmentEventPayload
  [Events.SHIPMENT_CANCEL_FAILED]: ShipmentEventPayload
  [Events.REMITTANCE_CONFIRMED]: RemittanceEventPayload
  [Events.REMITTANCE_VOIDED]: RemittanceEventPayload
  [Events.REMITTANCE_DIFFERENCE_WRITTEN_OFF]: RemittanceDifferenceWrittenOffPayload
  [Events.REMITTANCE_SURPLUS_DECIDED]: RemittanceSurplusDecidedPayload
  [Events.CARRIER_GUIDES_PURCHASED]: CarrierGuidesMovementPayload
  [Events.CARRIER_GUIDES_PURCHASE_VOIDED]: CarrierGuidesMovementPayload
  [Events.REMITTANCE_OVERDUE]: RemittanceOverduePayload
  [Events.DSR_DEADLINE_APPROACHING]: DsrDeadlinePayload
  [Events.DSR_SELLER_DEADLINE_APPROACHING]: DsrSellerDeadlinePayload
  [Events.DSR_RETURNED_TO_REVIEW]: DsrAttentionPayload
  [Events.DSR_MANUAL_REVIEW]: DsrManualReviewPayload
  [Events.DSR_NOTICE_FAILED]: DsrAttentionPayload
  [Events.FINANCE_ENTRY_POSTED]: FinanceEntryPayload
  [Events.FINANCE_ENTRY_REVERSED]: FinanceEntryPayload
  [Events.FINANCE_POSTING_FAILED]: FinancePostingFailedPayload
  [Events.FINANCE_CHAIN_BROKEN]: FinanceChainBrokenPayload
  [Events.FISCAL_DOCUMENT_ACCEPTED]: FiscalDocumentAcceptedPayload
  [Events.FISCAL_DOCUMENT_VOIDED]: FiscalDocumentVoidedPayload
  [Events.FISCAL_DELIVERY_NOT_SENT]: FiscalDeliveryNotSentPayload
  [Events.FISCAL_DOCUMENT_REJECTED]: FiscalDocumentRejectedPayload
  [Events.FISCAL_DOCUMENT_STUCK]: FiscalDocumentStuckPayload
  [Events.FISCAL_RETRANSMIT_DEADLINE]: FiscalRetransmitDeadlinePayload
  [Events.FISCAL_VOID_RETRANSMIT_DEADLINE]: FiscalRetransmitDeadlinePayload
  [Events.FISCAL_REMISSION_VOID_DEADLINE]: FiscalRemissionVoidDeadlinePayload
  [Events.FISCAL_ENTRY_MISMATCH]: FiscalEntryMismatchPayload
  [Events.FISCAL_SELLER_INDEX_UNREADABLE]: SellerIndexUnreadablePayload
  [Events.FISCAL_CONTINGENCY_ALERT]: FiscalContingencyAlertPayload
  [Events.FINANCE_PERIOD_CLOSED]: FinancePeriodPayload
  [Events.FINANCE_PERIOD_REOPENED]: FinancePeriodPayload
  [Events.PURCHASE_ORDER_RECEIVED]: PurchaseOrderReceivedPayload
  [Events.WEBHOOK_AUTO_DISABLED]: WebhookAutoDisabledPayload
  [Events.PLUGIN_ERROR]: PluginErrorPayload
  [Events.CARRIER_STATUS_UNMAPPED]: CarrierStatusUnmappedPayload
  [Events.CARRIER_GUIDE_BALANCE_ALERT]: CarrierGuideBalanceAlertPayload
  [Events.CARRIER_BENEFIT_ALERT]: CarrierBenefitAlertPayload
  [Events.BULK_LABELS_PROGRESS]: BulkLabelsProgressPayload
  [Events.BULK_LABELS_DONE]: BulkLabelsDonePayload
  [Events.PICKUP_MANUAL_REQUIRED]: PickupManualRequiredPayload
  [Events.PICKUP_CUTOFF_APPROACHING]: PickupCutoffApproachingPayload
  [Events.INVENTORY_MOVED]: InventoryMovedPayload
  [Events.INVENTORY_LOW]: InventoryLowPayload
  [Events.COUNT_SUBMITTED]: CountSubmittedPayload
  [Events.TRANSFER_DISPATCHED]: TransferChangedPayload
  [Events.TRANSFER_RECEIVED]: TransferChangedPayload
  [Events.TRANSFER_CANCELLED]: TransferChangedPayload
  [Events.PRODUCT_CREATED]: ProductChangedPayload
  [Events.PRODUCT_UPDATED]: ProductChangedPayload
  [Events.PRODUCT_DELETED]: ProductChangedPayload
  [Events.TAG_CREATED]: TagChangedPayload
  [Events.TAG_UPDATED]: TagChangedPayload
  [Events.TAG_DELETED]: TagChangedPayload
  [Events.SNIPPET_CREATED]: SnippetChangedPayload
  [Events.SNIPPET_UPDATED]: SnippetChangedPayload
  [Events.SNIPPET_DELETED]: SnippetChangedPayload
  [Events.STORE_SETTINGS_UPDATED]: StoreSettingsUpdatedPayload
}

// What crosses the bridge from the worker to the api instances: the same payloads with the text taken
// out, because nothing with text leaves the server (the client reads it through the REST api)
export type BridgedPayloads = Omit<
  DomainEventPayloads,
  typeof Events.MESSAGE_RECEIVED | typeof Events.CONVERSATION_CREATED
> & {
  [Events.MESSAGE_RECEIVED]: Omit<MessageReceivedPayload, 'contentPreview'>
  [Events.CONVERSATION_CREATED]: Omit<ConversationCreatedPayload, 'firstMessageContent'>
}
