import type { AnalyticsEventName } from '@platform/core/analytics'
import type {
  ChannelId,
  DigestFrequency,
  FinanceEventKind,
  FinanceSourceType,
  OriginMediaSlot
} from '@platform/core/domain'
import type { EventName } from '@platform/core/events'
import { ExportTypes, type ExportType } from '@platform/core/exports'
import type { Locale } from '@platform/core/i18n'

import { AuditAction, type AuditActionType } from '../audit'

import type { EmailTemplate } from './email-templates'
import type { JobName, QueueName } from './queue-names'

// Every payload is a plain, JSON-serializable object and carries correlationId when it originates
// from a request (TDD_04 §1.3). The payload of the channel-event job arrives with the plugin SDK
// (Step 2.5), because it uses a type that step creates.
export interface BaseJob {
  correlationId?: string
}

// email: one job type, the template decides content and subject
export interface SendEmailJob extends BaseJob {
  template: EmailTemplate
  to: string | string[]
  locale: Locale
  data: Record<string, unknown> // Validated against the template's schema when it is rendered
  attachments?: { filename: string; contentBase64: string; contentType: string }[]
  headers?: Record<string, string> // Extra mail headers, e.g. List-Unsubscribe
  tags: { storeId?: string; template: EmailTemplate } // Echoed back by the Resend webhook (TDD_07 §5.4)
  // The closing notice of a data request: the mail processor confirms it on the request (Step 7.2-H2b-2). Ids only, never the address
  dsrNotice?: { requestId: string; storeId: string }
}

// The email of an invitation is waiting in the outbox of the invitation. The job holds ids only: the link, the token and the address stay
// sealed in the row and are never in the queue.
export interface DeliverInvitationEmailJob extends BaseJob {
  storeId: string
  invitationId: string
}

// A magic link was requested. The api does the same for any address (count the limit, queue this),
// so how long it takes tells nothing about who has an account; the worker does the rest. The job
// holds the address only, never a token, and is removed once done.
export interface RequestMagicLinkJob extends BaseJob {
  email: string // Already trimmed and lower-cased
}

// webhooks
export interface TriggerWebhookJob extends BaseJob {
  webhookId: string // Tenant Webhook row
  storeId: string
  deliveryId: string // Made when the event is queued and kept by every retry: the receiver dedupes on it
  event: EventName
  payload: Record<string, unknown>
}

// The delivery of one event to the webhook endpoint of one plugin installation (TDD_10 §6.5). The endpoint and the secret are
// the ones kept on the installation, never read from the manifest; the payload is already redacted to the granted scopes.
export interface TriggerPluginWebhookJob extends BaseJob {
  pluginInstallationId: string
  storeId: string
  deliveryId: string // Made when the event is queued and kept by every retry: the receiver dedupes on it
  event: EventName
  payload: Record<string, unknown>
  // The last delivery of an installation that was revoked (`plugin.revoked`): sent while the installation is revoked and its
  // endpoint and secret are still there; once it is over they are removed
  final?: boolean
}

// notifications
export interface SendWebPushJob extends BaseJob {
  userId: string
  notificationId: string
}
export interface QueueEmailDigestJob extends BaseJob {
  userId: string
  notificationId: string
}
export interface SendEmailDigestJob extends BaseJob {
  userId: string
  frequency: DigestFrequency
}

// analytics
export interface TrackAnalyticsJob extends BaseJob {
  event: AnalyticsEventName // TDD_11 §7.1
  storeId: string
  data: Record<string, unknown>
  timestamp: string
  // What identifies the event for its producer (the Svix id of a webhook): a job redelivered after a stalled worker carries the
  // same key and writes no second row
  eventKey?: string
}
export interface RollupJob extends BaseJob {
  storeId: string
  periodStart: string
  periodEnd: string
}

// exports
// The kinds, formats and states live in the domain: the web page of the exports center reads them
// and may not import from the platform layer. Re-exported so the api and the worker keep one path.
export {
  ExportFormats,
  ExportStatus,
  ExportTypes,
  type ExportFormat,
  type ExportStatusType,
  type ExportType
} from '@platform/core/exports'

// Maps every ExportType to the AuditAction written when the file is generated (TDD_07 §6.6).
export const ExportAuditActions: Record<ExportType, AuditActionType> = {
  [ExportTypes.CONVERSATIONS]: AuditAction.CONVERSATION_EXPORTED,
  [ExportTypes.CUSTOMERS]: AuditAction.CUSTOMER_EXPORTED,
  [ExportTypes.ORDERS]: AuditAction.ORDER_EXPORTED,
  [ExportTypes.AUDIT_LOG]: AuditAction.AUDIT_LOG_EXPORTED,
  [ExportTypes.ANALYTICS]: AuditAction.ANALYTICS_EXPORTED,
  [ExportTypes.MEDIA_ZIP]: AuditAction.MEDIA_BULK_DOWNLOADED
}

// The store of the row, for the context of the job: required, and never looked up (a job with no store fails). A report and an export
// always belong to one store.
export interface GenerateExportJob extends BaseJob {
  exportId: string // Everything else is on the Export row
  storeId: string
}
// `day` is the calendar day of the zone of the report that the dispatcher queued it for: a job that waits or is retried reports
// the period of that day, never the one of the moment it runs
export interface GenerateScheduledReportJob extends BaseJob {
  reportId: string
  day: string
  storeId: string // As on GenerateExportJob
}
export interface DsrExportJob extends BaseJob {
  requestId: string
}
export interface DsrEraseJob extends BaseJob {
  requestId: string
}
export interface ExportAuditLogsJob extends BaseJob {
  before: string
}

// heavy processing
// Whose database work a file job is: the store of a file, or the person of an avatar (a picture of a person has no store). Exactly one,
// required, and never looked up by the worker: row security shows a job only the rows of its own context.
export type MediaScope =
  { storeId: string; userId?: undefined } | { userId: string; storeId?: undefined }
export type ScanFileJob = BaseJob & { mediaId: string } & MediaScope
export type ProcessImageJob = BaseJob & { mediaId: string } & MediaScope
// The picture of an ad, fetched by the core from the link the provider sent; the link is read from
// the origin row when the job runs, never carried in the job
export interface FetchOriginMediaJob extends BaseJob {
  storeId: string
  originId: string
  slot: OriginMediaSlot
}
// The submission of one fiscal document: the id only, the worker reads the row as it is (TDD_18 §8.3)
export interface SubmitFiscalDocumentJob extends BaseJob {
  organizationId: string
  documentId: string
}
// The report of one contingency of an issuer: the ids only, the worker reads the rows as they are (Step 4B.7c-7)
export interface ReportFiscalContingencyJob extends BaseJob {
  organizationId: string
  contingencyId: string
}
// One step of one lot of a reported contingency (D16): the ids only, the worker reads the rows as they are
export interface ProcessFiscalBatchJob extends BaseJob {
  organizationId: string
  batchId: string
}
// The probe of one open contingency of an issuer (D2c): the ids only
export interface ProbeFiscalContingencyJob extends BaseJob {
  organizationId: string
  contingencyId: string
}
// The automatic entry of one event of one source (TDD_18 §6.1). The job carries which source and which event, never an amount: the worker
// reads the rows as they are when it runs, so a late or repeated job posts the same entry (the key makes it one).
export interface PostFinanceEventJob extends BaseJob {
  organizationId: string
  sourceType: FinanceSourceType
  sourceId: string
  kind: FinanceEventKind
  // The instant of the event when the source row has no date of its own (ISO)
  occurredAt?: string
}
// The daily check of the books of one organization (TDD_18 §6.1, §11): it finds the sources that should have an entry and have none and
// queues them again (never an amount: the posting job reads the rows), and compares the balances with the lines. It writes no entry.
export interface ReconcileFinanceJob extends BaseJob {
  organizationId: string
}
// The hourly look at the windows of the authority of one organization (D14b): ids only; it writes the mark that the person was told and its alert
export interface WarnFiscalDeadlinesJob extends BaseJob {
  organizationId: string
}
// The nightly re-seal of the sealed credentials of one organization after a rotation of the key (Step 7.3-S11c): ids only, never a secret
export interface ResealCredentialsJob extends BaseJob {
  organizationId: string
}
// The nightly binding of the sealed values of one organization to their rows (Step 7.3-S18): ids only, never a secret
export interface BindSealedValuesJob extends BaseJob {
  organizationId: string
}
// The nightly making of the blind index of the sellers of one organization (Step 7.2): ids only
export interface SellerIndexSweepJob extends BaseJob {
  organizationId: string
}
// The weekly check of the hash chain of one organization's journal (TDD_18 §11): read only; a break opens an incident that stops the close
export interface VerifyLedgerChainJob extends BaseJob {
  organizationId: string
  // The person who asked for the check to close an open incident (N-B8-1): the worker logs it, and only the weekly schedule leaves it out
  requestedBy?: string
}
// The daily check of the stock of one store against its ledger (TDD_16 §4.8): read only
export interface ReconcileInventoryJob extends BaseJob {
  storeId: string
}
// The daily check of the cash on delivery that one store's carriers still owe (TDD_17 §4.15): read only, it raises an event
export interface CheckRemittancesJob extends BaseJob {
  storeId: string
}
// One poll of one connection (TDD_17 §4.9); `includeOld` also asks the packages older than two weeks, once a day
export interface PollShipmentStatusJob extends BaseJob {
  storeId: string
  connectionId: string
  includeOld: boolean
}
// The owner mapped a code of a carrier (TDD_17 §4.17): the events kept under that code are applied again, in order. The code is
// the normalized one (`providerStatusCodeOf`), the same the mapping row holds.
export interface ReprocessCarrierEventsJob extends BaseJob {
  storeId: string
  connectionId: string
  providerCode: string
  // The person who mapped the code: the moves of the replay say whose mapping they follow (the shipment moves are the system's)
  requestedBy?: string
}
// One bulk run of labels (TDD_17 §4.6): the orders, in the order the agent selected them, and who asked are on the BulkLabelJob row
// and are read from it when the job runs. What the request chose for every order of the run (the carrier, its places, the pickup) and whether
// the person could override the price travel here, because the row has no column for them.
export interface BulkLabelsMergeJob extends BaseJob {
  storeId: string
  jobId: string
  connectionId?: string
  // The places the request chose once for every order (only with `connectionId`, for a carrier that asks for them)
  locationIds?: { departmentId: string; municipalityId: string }
  // The same for a run that follows each order's planned carrier: the pair of each connection that asks for places
  locationsByConnection?: Record<string, { departmentId: string; municipalityId: string }>
  pickup?: { date: string; from: string; to: string }
  canOverridePrice: boolean
}
// The void of one guide at its carrier (TDD_17 §4.8): the shipment is already CANCEL_PENDING when this is queued. Who asked
// signs the moves of the history; null is the system.
export interface CancelShipmentJob extends BaseJob {
  storeId: string
  shipmentId: string
  requestedBy: string | null
}
// The carrier is asked for a pickup, or told that the count it holds is out of date (TDD_17 §4.10). The pickup row says which: the
// job carries no count, the worker reads the pickup as it is when it runs. Who asked signs the audit; null is the system.
export interface SyncPickupJob extends BaseJob {
  storeId: string
  pickupId: string
  requestedBy: string | null
}
// The one job of the minute that looks at every connection with pickups (TDD_17 §4.10). It carries the minute it was made for, so the
// evaluation is of that moment and a late start does not look at another.
export interface EvaluatePickupsJob extends BaseJob {
  // Minutes since the epoch
  minute: number
}
export interface FetchInboundMediaJob extends BaseJob {
  messageId: string
  // Place of the file in the message: with the message it names the media, so a retry is one file
  index: number
  storeId: string
  pluginId: ChannelId
  connectionId: string
  mediaRef: string
  // The id the plugin asked the stored file to have; absent, it is derived from the message and the place
  mediaId?: string
  contentType: string
  filename: string | null
}
// inbound: the profile of one customer identity, read again from the database when the job runs
export interface FetchCustomerProfileJob extends BaseJob {
  storeId: string
  identityId: string
  // The ChannelConnection row that delivered the message: the one whose token reads the profile
  connectionRowId: string
}
// outbound: the message is read again by id, so a retry sends what is stored now and not a copy
export interface SendOutboundMessageJob extends BaseJob {
  storeId: string
  messageId: string
}
// outbound: the reaction of one agent to one message. The row is read again when the job runs (no row
// is a reaction taken back); `version` is when the reaction was set, so that a job of an earlier
// emoji can tell that a newer one is on its way and leaves it alone.
export interface SendOutboundReactionJob extends BaseJob {
  storeId: string
  messageId: string
  // The person that reacted; null when a plugin did (`pluginId`). Jobs made before a plugin could react carry a user id.
  userId: string | null
  // The plugin that reacted (it reacts as the system, with no user)
  pluginId?: string | undefined
  version: number
  // The file of an album the reaction is under; absent: the message itself
  mediaId?: string | undefined
}
// An agent's edit or deletion of a message of ours. `version` is the `version` of the message when the
// agent asked: it only gives each request its own job id.
export interface SendOutboundEditJob extends BaseJob {
  storeId: string
  messageId: string
  version: number
}
export interface SendOutboundDeleteJob extends BaseJob {
  storeId: string
  messageId: string
  version: number
}
// The text of a message (under its first file) that an agent asked to send again; `version` only gives each request its own job id
export interface SendOutboundCaptionJob extends BaseJob {
  storeId: string
  messageId: string
  version: number
}
// The agent read the conversation up to `messageId`, the latest message of the customer that has an id at
// the channel. Nothing is stored about it: the job is best effort.
export interface SendOutboundReadReceiptJob extends BaseJob {
  storeId: string
  conversationId: string
  messageId: string
}
// An agent started (`active`) or stopped typing in the conversation. Nothing is stored: the job is best
// effort and never retried, since a typing indicator that arrives late shows the wrong thing.
export interface SendOutboundTypingJob extends BaseJob {
  storeId: string
  conversationId: string
  active: boolean
  // When the agent did it (epoch ms): the worker drops a job that went stale or that a newer one overtook
  at: number
}
export interface EnforceRetentionJob extends BaseJob {
  storeId: string
}
// The data that hangs from an erased customer is cleared (Step 7.2-C). Holds ids only: nothing about the person travels in the queue
export interface EraseCustomerDataJob extends BaseJob {
  storeId: string
  customerId: string
}

// A request for the data of a person, made on the public form (Step 7.2-H1). The queue carries the request SEALED (AES-GCM, see
// `sealDsrIntake`): the address of the person is never in the clear in Redis, nor in the name or the id of the job
export interface DsrIntakeJob extends BaseJob {
  sealed: string
}

// dead letter: a copy kept for triage; the failed job itself stays in its original queue
export interface DeadLetterJob {
  originalQueue: QueueName
  originalJobName: JobName
  originalJobId: string | undefined
  originalData: unknown
  error: string
  failedAt: string
}

// The id of the one job that tells a plugin its installation was revoked: made of the installation and the moment of the revocation,
// so that asking for it again while it is queued adds nothing, and a later revocation of the same installation is a new job
export const pluginRevokedJobId = (installationId: string, revokedAt: Date): string =>
  `plugin-revoked-${installationId}-${revokedAt.getTime()}`
