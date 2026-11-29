// Prisma stores these as String (not native enums) so values can be added without a migration.
// The TypeScript enum is the source of truth for validation. Every String column that holds a
// state has an enum here (see the "Prisma column -> enum" table in TDD_02 §5).

export enum ConversationStatus {
  OPEN = 'OPEN',
  PENDING = 'PENDING',
  RESOLVED = 'RESOLVED',
  ARCHIVED = 'ARCHIVED',
  SNOOZED = 'SNOOZED',
  SPAM = 'SPAM'
}

export enum OrderStatus {
  PENDING_CONFIRMATION = 'PENDING_CONFIRMATION',
  CONFIRMED = 'CONFIRMED',
  PREPARING = 'PREPARING',
  SHIPPED = 'SHIPPED',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
  RETURNED = 'RETURNED'
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  REFUNDED = 'REFUNDED'
}

export enum PaymentMethod {
  CASH = 'CASH',
  TRANSFER = 'TRANSFER',
  CARD = 'CARD',
  CASH_ON_DELIVERY = 'CASH_ON_DELIVERY',
  OTHER = 'OTHER'
}

export enum MessageType {
  TEXT = 'TEXT',
  IMAGE = 'IMAGE',
  VIDEO = 'VIDEO',
  AUDIO = 'AUDIO',
  DOCUMENT = 'DOCUMENT',
  LOCATION = 'LOCATION',
  CONTACTS = 'CONTACTS',
  INTERNAL_NOTE = 'INTERNAL_NOTE',
  SYSTEM = 'SYSTEM',
  PRODUCT_CARD = 'PRODUCT_CARD',
  ORDER_SUMMARY = 'ORDER_SUMMARY',
  TEMPLATE = 'TEMPLATE'
}

export enum AuthorType {
  CUSTOMER = 'customer',
  AGENT = 'agent',
  SYSTEM = 'system',
  // Written in the provider's own app (the owner's phone): the platform stores it but no one of the team sent it
  EXTERNAL = 'external'
}

export enum DeliveryStatus {
  QUEUED = 'queued',
  SENT = 'sent',
  DELIVERED = 'delivered',
  READ = 'read',
  FAILED = 'failed'
}

export enum MembershipStatus {
  ACTIVE = 'ACTIVE',
  // Kept in the store with the role it had, but with no access at all; reactivating brings it back
  SUSPENDED = 'SUSPENDED',
  REVOKED = 'REVOKED'
}

// The status column is plain text: one place decides what reads as suspended
export function isSuspended(status: string): boolean {
  return status === String(MembershipStatus.SUSPENDED)
}

export enum InvitationStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  EXPIRED = 'EXPIRED',
  REVOKED = 'REVOKED'
}

// Where the email of an invitation stands, read by the person who invited (Step 7.3-S17): derived from the outbox of the row, never stored
export enum InvitationEmailStatus {
  PENDING = 'pending',
  SENT = 'sent',
  FAILED = 'failed',
  // No email on its way, none sent, none given up: an invitation older than the outbox, or one whose outbox was cleared by its expiry. Nothing is said about it
  NOT_SENT = 'not_sent'
}

export enum ChannelConnectionStatus {
  ACTIVE = 'active',
  ERROR = 'error',
  DISCONNECTED = 'disconnected'
}

// Replaces the v1.1 enum (TDD_16 §3). The ledger is append-only.
export enum InventoryMovementType {
  RECEIPT = 'receipt', // onHand +q (receiving, opening stock)
  ISSUE = 'issue', // onHand -q and reserved -q (order shipped, consumes its reservation)
  RESERVE = 'reserve', // reserved +q
  RELEASE = 'release', // reserved -q
  ADJUSTMENT_IN = 'adjustment_in', // onHand +q (manual, needs a reason)
  ADJUSTMENT_OUT = 'adjustment_out', // onHand -q (manual, needs a reason)
  TRANSFER_OUT = 'transfer_out', // onHand -q (transfer dispatched)
  TRANSFER_IN = 'transfer_in', // onHand +q (transfer received)
  COUNT_IN = 'count_in', // onHand +q (count variance)
  COUNT_OUT = 'count_out', // onHand -q (count variance)
  RETURN_IN = 'return_in' // onHand +q (returned order restocked)
}

export enum InventoryAdjustmentReason {
  OPENING_STOCK = 'opening_stock',
  DAMAGED = 'damaged',
  LOST = 'lost',
  FOUND = 'found',
  CORRECTION = 'correction',
  OTHER = 'other'
}

export enum InventoryReferenceType {
  ORDER = 'order',
  TRANSFER = 'transfer',
  COUNT = 'count',
  RETURN = 'return',
  // Goods received against a purchase order (TDD_18 §4.2 E10): the id is the receipt
  PURCHASE_RECEIPT = 'purchase_receipt',
  MANUAL = 'manual'
}

export enum TransferStatus {
  DRAFT = 'draft',
  IN_TRANSIT = 'in_transit',
  RECEIVED = 'received',
  CANCELLED = 'cancelled'
}

export enum TransferShortageAction {
  WRITE_OFF = 'write_off',
  RETURN_TO_SOURCE = 'return_to_source'
}

export enum CountStatus {
  DRAFT = 'draft',
  COUNTING = 'counting',
  REVIEW = 'review',
  APPLIED = 'applied',
  CANCELLED = 'cancelled'
}

export enum MediaStatus {
  PENDING = 'pending',
  CLEAN = 'clean',
  INFECTED = 'infected',
  // The scan could not give a verdict after every try: terminal, never served, never queued again
  UNSCANNABLE = 'unscannable'
}

export enum WebhookStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled', // Auto-disabled after repeated failures, TDD_07 §2
  PAUSED = 'paused' // Paused by the store admin
}

export enum PluginInstallationStatus {
  PENDING_SETUP = 'pending_setup',
  ACTIVE = 'active',
  DISABLED = 'disabled',
  REVOKED = 'revoked'
}

// Marketplace catalog entry (TDD_10 §8). The marketplace is deferred; the owner's private
// plugins are stored APPROVED.
export enum PluginStatus {
  SUBMITTED = 'submitted',
  CHANGES_REQUESTED = 'changes_requested',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  SUSPENDED = 'suspended',
  // A plugin the organization removed while its channel still holds conversations: out of the catalog, the registry and the
  // organization's count, and kept for the history of those conversations (N-A7-08)
  ARCHIVED = 'archived'
}

export enum ApiKeyStatus {
  ACTIVE = 'active',
  REVOKED = 'revoked',
  // Never stored: what the list shows for an active key whose date has passed
  EXPIRED = 'expired'
}

export enum DsrType {
  ACCESS = 'access',
  PORTABILITY = 'portability',
  RECTIFICATION = 'rectification',
  ERASURE = 'erasure',
  RESTRICTION = 'restriction',
  OBJECTION = 'objection',
  // The data of the seller of a purchase from an excluded subject: belongs to the organization (no store), opened by a person of it (DSR-seller PR 2a)
  EXCLUDED_SUBJECT_SELLER = 'excluded_subject_seller'
}

export enum DsrStatus {
  PENDING_VERIFICATION = 'pending_verification',
  IN_PROGRESS = 'in_progress',
  MANUAL_REVIEW = 'manual_review',
  COMPLETED = 'completed',
  REJECTED = 'rejected',
  // An approved erasure that a reviewer pulled back during its grace period (Step 7.2-H1b)
  CANCELLED = 'cancelled'
}

export enum VerificationTokenType {
  MAGIC_LINK = 'magic_link',
  DSR_VERIFICATION = 'dsr_verification',
  // The link of the mail that hands a person the file of their access or portability request (Step 7.2-H2b-3)
  DSR_EXPORT_DOWNLOAD = 'dsr_export_download'
}

export enum NotificationChannel {
  IN_APP = 'in_app',
  PUSH = 'push',
  EMAIL = 'email',
  SOUND = 'sound'
}

export enum DigestFrequency {
  IMMEDIATE = 'immediate',
  HOURLY = 'hourly',
  DAILY = 'daily',
  OFF = 'off'
}

// Shipping (TDD_17 §3)

export enum ShipmentStatus {
  CREATING = 'creating', // row written, carrier call in flight
  LABEL_CREATED = 'label_created',
  PICKED_UP = 'picked_up',
  IN_TRANSIT = 'in_transit',
  OUT_FOR_DELIVERY = 'out_for_delivery',
  FAILED_ATTEMPT = 'failed_attempt',
  DELIVERED = 'delivered',
  RETURNING = 'returning', // the carrier is bringing the package back
  RETURNED = 'returned', // it arrived back at the sender
  CANCEL_PENDING = 'cancel_pending',
  CANCELLED = 'cancelled',
  CANCEL_FAILED = 'cancel_failed',
  REQUIRES_REVIEW = 'requires_review', // the outcome of the carrier call is unknown (TDD_17 §4.5)
  FAILED = 'failed' // the carrier refused; no guide exists
}

export enum ShipmentKind {
  OUTBOUND = 'outbound',
  RETURN = 'return'
}

export enum ShippingPayer {
  SENDER = 'sender',
  RECIPIENT = 'recipient'
}

export enum GuideRefundStatus {
  NOT_APPLICABLE = 'not_applicable',
  PENDING = 'pending',
  CONFIRMED = 'confirmed',
  NOT_SUPPORTED = 'not_supported'
}

export enum ShipmentEventSource {
  WEBHOOK = 'webhook',
  POLL = 'poll',
  MANUAL = 'manual',
  SYSTEM = 'system'
}

// Where a CarrierStatusMapping row comes from (TDD_17 §4.17)
export enum CarrierStatusMappingSource {
  DEFAULT = 'default', // seeded from the plugin's statusCatalog()
  CUSTOM = 'custom' // set by the owner
}

export enum CarrierConnectionStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled',
  ERROR = 'error'
}

export enum PickupStatus {
  PENDING = 'pending',
  REQUIRES_REVIEW = 'requires_review',
  REQUESTED = 'requested',
  CONFIRMED = 'confirmed',
  MANUAL_REQUIRED = 'manual_required',
  CANCELLED = 'cancelled',
  FAILED = 'failed'
}

export enum BulkLabelJobStatus {
  QUEUED = 'queued',
  RUNNING = 'running',
  COMPLETED = 'completed',
  COMPLETED_WITH_ERRORS = 'completed_with_errors',
  FAILED = 'failed'
}

export enum OrderConfirmationChannel {
  MESSAGE_REPLY = 'message_reply',
  CALL = 'call',
  IN_PERSON = 'in_person',
  AT_CREATION = 'at_creation',
  OTHER = 'other'
}

// How the books and the fiscal documents read the credit of the replacement of an exchange (column `orders.exchange_credit_mode`). Null is
// NET: every replacement made before the column, whose entry and documents were posted with the credit as a discount. Only a replacement
// made after it is GROSS: a sale at the full price, the credit consumed from the customer's advances.
export enum ExchangeCreditMode {
  NET = 'net',
  GROSS = 'gross'
}

export enum OrderReturnType {
  REFUND = 'refund',
  EXCHANGE = 'exchange'
}

export enum OrderReturnStatus {
  REQUESTED = 'requested',
  APPROVED = 'approved',
  IN_TRANSIT = 'in_transit',
  RECEIVED = 'received',
  COMPLETED = 'completed',
  REJECTED = 'rejected',
  CANCELLED = 'cancelled'
}

export enum OrderReturnCondition {
  RESELLABLE = 'resellable',
  DEFECTIVE = 'defective',
  DAMAGED = 'damaged'
}

export enum PriceApprovalStatus {
  NOT_REQUIRED = 'not_required',
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected'
}

export enum CodStatus {
  NOT_APPLICABLE = 'not_applicable',
  NOT_DELIVERED = 'not_delivered',
  PENDING_REMITTANCE = 'pending_remittance',
  REMITTED = 'remitted',
  DISCREPANCY = 'discrepancy',
  // The difference of a remittance that did not match was written off by a person (TDD_18 §4.2 E7): terminal
  WRITTEN_OFF = 'written_off',
  VOID = 'void'
}

export enum RemittanceStatus {
  DRAFT = 'draft',
  CONFIRMED = 'confirmed',
  VOIDED = 'voided'
}

export enum RemittanceLineOutcome {
  MATCHED = 'matched',
  AMOUNT_DIFFERS = 'amount_differs',
  NOT_FOUND = 'not_found',
  NOT_DELIVERED = 'not_delivered',
  ALREADY_REMITTED = 'already_remitted',
  DUPLICATE_IN_FILE = 'duplicate_in_file'
}

// A scanning session of the returns reception (TDD_17 §4.16). `processing` is the claim of the run that is completing it; a run
// that left a package failed ends as `completed_with_errors`, and completing again retries what failed
export enum ReceptionBatchStatus {
  DRAFT = 'draft',
  PROCESSING = 'processing',
  COMPLETED = 'completed',
  COMPLETED_WITH_ERRORS = 'completed_with_errors'
}

export enum ReceptionItemOutcome {
  RECEIVED = 'received',
  FAILED = 'failed'
}

// Display metadata co-located with the enums, as i18n keys and never as strings. The frontend
// resolves them with next-intl; emails resolve them with the server-side renderer.

export const ConversationStatusI18nKeys: Record<ConversationStatus, string> = {
  [ConversationStatus.OPEN]: 'conversations.status.OPEN',
  [ConversationStatus.PENDING]: 'conversations.status.PENDING',
  [ConversationStatus.RESOLVED]: 'conversations.status.RESOLVED',
  [ConversationStatus.ARCHIVED]: 'conversations.status.ARCHIVED',
  [ConversationStatus.SNOOZED]: 'conversations.status.SNOOZED',
  [ConversationStatus.SPAM]: 'conversations.status.SPAM'
}

export const OrderStatusI18nKeys: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_CONFIRMATION]: 'orders.status.PENDING_CONFIRMATION',
  [OrderStatus.CONFIRMED]: 'orders.status.CONFIRMED',
  [OrderStatus.PREPARING]: 'orders.status.PREPARING',
  [OrderStatus.SHIPPED]: 'orders.status.SHIPPED',
  [OrderStatus.DELIVERED]: 'orders.status.DELIVERED',
  [OrderStatus.CANCELLED]: 'orders.status.CANCELLED',
  [OrderStatus.RETURNED]: 'orders.status.RETURNED'
}

export const ConversationStatusColors: Record<ConversationStatus, string> = {
  [ConversationStatus.OPEN]: 'bg-blue-100 text-blue-800',
  [ConversationStatus.PENDING]: 'bg-yellow-100 text-yellow-800',
  [ConversationStatus.RESOLVED]: 'bg-green-100 text-green-800',
  [ConversationStatus.ARCHIVED]: 'bg-gray-100 text-gray-800',
  [ConversationStatus.SNOOZED]: 'bg-purple-100 text-purple-800',
  [ConversationStatus.SPAM]: 'bg-red-100 text-red-800'
}

export const OrderStatusColors: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_CONFIRMATION]: 'bg-yellow-100 text-yellow-800',
  [OrderStatus.CONFIRMED]: 'bg-blue-100 text-blue-800',
  [OrderStatus.PREPARING]: 'bg-purple-100 text-purple-800',
  [OrderStatus.SHIPPED]: 'bg-indigo-100 text-indigo-800',
  [OrderStatus.DELIVERED]: 'bg-green-100 text-green-800',
  [OrderStatus.CANCELLED]: 'bg-gray-100 text-gray-800',
  [OrderStatus.RETURNED]: 'bg-red-100 text-red-800'
}

// The three notes of an order are three fields, each with its own audience (TDD_09 §5.2, decided 2026-11-10):
// customerNotes (the customer's own words, also on the carrier label), internalNotes (customer care: members with a
// permission on the order, never the customer, a channel, a plugin or the label) and packingNotes (for whoever packs
// the order, same audience as internalNotes).
export type OrderEditableField =
  | 'items'
  | 'shipping'
  | 'discount'
  | 'address'
  | 'recipientPhones'
  | 'scheduledDeliveryDate'
  | 'paymentMethod'
  | 'customerNotes'
  | 'internalNotes'
  | 'packingNotes'
  | 'trackingNumber'

// Which order statuses allow which edits: encodes the business rule once. trackingNumber is
// read-only while the order has an active shipment (TDD_17 §4.1); the service enforces that.
// packingNotes ends when the order leaves the warehouse: nobody packs a SHIPPED order, so its note has no reader.
export const OrderEditableFields = {
  [OrderStatus.PENDING_CONFIRMATION]: [
    'items',
    'shipping',
    'discount',
    'address',
    'recipientPhones',
    'scheduledDeliveryDate',
    'paymentMethod',
    'customerNotes',
    'internalNotes',
    'packingNotes'
  ],
  [OrderStatus.CONFIRMED]: [
    'items',
    'shipping',
    'discount',
    'address',
    'recipientPhones',
    'scheduledDeliveryDate',
    'paymentMethod',
    'customerNotes',
    'internalNotes',
    'packingNotes'
  ],
  [OrderStatus.PREPARING]: [
    'shipping',
    'address',
    'recipientPhones',
    'scheduledDeliveryDate',
    'customerNotes',
    'internalNotes',
    'packingNotes'
  ],
  [OrderStatus.SHIPPED]: [
    'address',
    'recipientPhones',
    'customerNotes',
    'internalNotes',
    'trackingNumber'
  ],
  [OrderStatus.DELIVERED]: ['customerNotes', 'internalNotes'],
  [OrderStatus.CANCELLED]: [],
  [OrderStatus.RETURNED]: ['customerNotes', 'internalNotes']
} as const satisfies Record<OrderStatus, readonly OrderEditableField[]>

// A payment recorded by hand (v1.2 has no online payment). A failed attempt can be tried again or end up paid; a paid
// order can be refunded; a refund is final.
export const PaymentStatusTransitions: Record<PaymentStatus, readonly PaymentStatus[]> = {
  [PaymentStatus.PENDING]: [PaymentStatus.COMPLETED, PaymentStatus.FAILED],
  [PaymentStatus.FAILED]: [PaymentStatus.PENDING, PaymentStatus.COMPLETED],
  [PaymentStatus.COMPLETED]: [PaymentStatus.REFUNDED],
  [PaymentStatus.REFUNDED]: []
}

// Valid state transitions: they prevent illegal jumps. SHIPPED is reachable straight from
// CONFIRMED because a guide may be created and picked up without the packing step (TDD_17 §3).
export const OrderStatusTransitions: Record<OrderStatus, readonly OrderStatus[]> = {
  [OrderStatus.PENDING_CONFIRMATION]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.PREPARING, OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.PREPARING]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED, OrderStatus.RETURNED],
  [OrderStatus.DELIVERED]: [OrderStatus.RETURNED],
  [OrderStatus.CANCELLED]: [],
  [OrderStatus.RETURNED]: []
}

export const ConversationStatusTransitions: Record<
  ConversationStatus,
  readonly ConversationStatus[]
> = {
  [ConversationStatus.OPEN]: [
    ConversationStatus.PENDING,
    ConversationStatus.RESOLVED,
    ConversationStatus.SNOOZED,
    ConversationStatus.SPAM
  ],
  [ConversationStatus.PENDING]: [
    ConversationStatus.OPEN,
    ConversationStatus.RESOLVED,
    ConversationStatus.SNOOZED,
    ConversationStatus.SPAM
  ],
  [ConversationStatus.RESOLVED]: [ConversationStatus.OPEN, ConversationStatus.ARCHIVED],
  [ConversationStatus.SNOOZED]: [ConversationStatus.OPEN],
  [ConversationStatus.ARCHIVED]: [ConversationStatus.OPEN],
  [ConversationStatus.SPAM]: [ConversationStatus.OPEN]
}
