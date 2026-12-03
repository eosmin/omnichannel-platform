import {
  AppPaths,
  DSR_EXPORT_FRAGMENT_KEY,
  DSR_VERIFY_FRAGMENT_KEY,
  DsrNoticeStatuses,
  type DsrNoticeStatus,
  type RetentionField
} from '@platform/core/domain'

// Whether the executor of approved erasures exists: the nightly sweep `dsr-erase-due` of Step 7.2-H2b-1. A function, not a bare constant read in
// a condition. It lets an erasure be approved; it does NOT turn the public form on (that is `DSR_PUBLIC_INTAKE_ENABLED`, off by default and
// the owner's decision)
export const dsrExecutorAvailable = (): boolean => DSR_EXECUTOR_AVAILABLE
const DSR_EXECUTOR_AVAILABLE = true

// Whether the WHOLE public flow is ready to take requests from strangers: the sweep exists (H2b-1), but the alert of day 25, the notices of a
// request given back and the executors of access and portability are H2b-2. The env schema refuses `DSR_PUBLIC_INTAKE_ENABLED=true` and the
// intake stays closed until this is true: the one that flips it is the PR that finishes H2b (an owner decision, with the adviser's word on the
// grace period)
export const dsrPublicFlowReady = (): boolean => DSR_PUBLIC_FLOW_READY
const DSR_PUBLIC_FLOW_READY = false

export const ComplianceConfig = {
  DSR_RESPONSE_DEADLINE_DAYS: 30,
  DSR_DEADLINE_ALERT_DAY: 25,
  DSR_EXTENSION_DAYS: 60,
  DSR_VERIFICATION_TOKEN_DAYS: 7,
  // The key a store gives to its public form: 128 random bits, 22 characters of base64url. It is public by design (it travels in the address of
  // the form), so it is not a secret, but nobody guesses it. The audit log keeps only the last `DSR_FORM_KEY_HINT_LENGTH` characters
  DSR_FORM_KEY_BYTES: 16,
  DSR_FORM_KEY_HINT_LENGTH: 4,
  DSR_EXPORT_LINK_DAYS: 7,
  BREACH_NOTIFICATION_HOURS: 72,
  // Owner, 2026-11-22 (option C): an approved erasure waits 7 days, cancelable, before the sweep carries it out. Always read this constant
  ERASURE_GRACE_PERIOD_DAYS: 7,
  UNMERGE_WINDOW_DAYS: 30,
  ERASED_CONTENT_PLACEHOLDER: '[erased]', // Written into Message.content on erasure
  // The clearing of the data of an erased customer runs again shortly after the first time and, in the sweep, for this many days after it was
  // marked: a write that was in flight when the erasure committed (a reply, an inbound message, a file that was being fetched) lands after the
  // first run, and a lock on the customer in the paths that write would invert the order of the merge (deadlock)
  ERASED_DATA_RECHECK_DELAY_MS: 15 * 60 * 1000,
  ERASED_DATA_RECHECK_DAYS: 2,
  // Approvals an erasure request needs before its grace period starts (Step 7.2-H1, owner decision of the coordinator): one in the
  // MVP, the audit keeps each approver so a store can ask for two
  DSR_ERASURE_APPROVALS_REQUIRED: 1,
  // The public intake (TDD_05 §10.2): what one address, one store and one body may cost, so the form cannot be used to mail a third party
  DSR_INTAKE_PER_EMAIL_PER_DAY: 3,
  DSR_INTAKE_PER_STORE_PER_DAY: 50,
  DSR_INTAKE_JOB_TTL_MS: 60 * 60 * 1000,
  // The review queue (Step 7.2-H1b): the longest reason a reviewer writes, and the page of the list
  DSR_REVIEW_REASON_MAX_LENGTH: 500,
  DSR_REVIEW_PAGE_SIZE: 25,
  DSR_REVIEW_MAX_PAGE_SIZE: 100,
  // Requests the expiry sweep closes per store and per run; the next run takes the rest
  DSR_EXPIRE_BATCH: 200,
  // The sweep that carries out the approved erasures (Step 7.2-H2b-1): requests per store and per run, the tries before a request goes back to
  // the review queue, and how long a try keeps the request for itself before another sweep may take it (a worker that died mid-try)
  DSR_ERASE_BATCH: 20,
  DSR_ERASE_MAX_ATTEMPTS: 3,
  DSR_ERASE_LEASE_MS: 60 * 60 * 1000,
  // Erasures whose record cannot be written, IN A ROW, after which the run takes no more requests: the database is refusing the
  // audit log, and each try it takes is spent
  DSR_ERASE_MAX_RECORD_FAILURES_IN_A_ROW: 3,
  // The transaction of one request erases every customer it names (the default of a job transaction is 15 s)
  DSR_ERASE_TRANSACTION_TIMEOUT_MS: 2 * 60 * 1000,
  // The closing notice of an ended request (Step 7.2-H2b-2): the mail job spends its own attempts in the mail queue; when it spends them all
  // the request is marked, and an erasure (whose sealed address is the only way to reach the person) is queued again on the next nights, this
  // many times in all, before it is given up and the address is cleared
  DSR_NOTICE_MAX_ATTEMPTS: 3,
  // The mail job of a closing notice is tried again for about half an hour, so a mail server that is down for ten minutes still gets it
  // (exponential from 30 s: the six waits add up to 31 min 30 s). A rejected or expired request has no sealed address, so this is its only
  // chance. It must stay under DSR_NOTICE_LEASE_MS
  DSR_NOTICE_MAIL_ATTEMPTS: 7,
  DSR_NOTICE_MAIL_BACKOFF_MS: 30_000,
  // A closing mail that was queued is not queued again for this long (the mail job spends its attempts within it)
  DSR_NOTICE_LEASE_MS: 60 * 60 * 1000,
  // A notice that was queued and neither confirmed nor failed after this long was lost with its job (a stalled job, a payload the processor
  // refused, a queue that lost it): it is given up, visibly, instead of waiting for ever
  DSR_NOTICE_STALE_HOURS: 24,
  // The export of an access or portability request (Step 7.2-H2b-2): tries before the request goes back to the review queue, how long a try
  // keeps the request before another sweep may take it, the most one export may hold (rows of each kind of record, bytes of the file) and
  // how long the link the reviewer gets lives
  DSR_EXPORT_MAX_ATTEMPTS: 3,
  DSR_EXPORT_LEASE_MS: 60 * 60 * 1000,
  DSR_EXPORT_MAX_ROWS_PER_KIND: 20_000,
  DSR_EXPORT_MAX_BYTES: 64 * 1024 * 1024,
  // The files of the person (what they sent in a chat) go in the same ZIP, read as a stream and never held whole: no more than this many, and
  // the whole ZIP (text and files) no more than this many bytes. Past either the request goes back to review (the reviewer arranges the copy)
  DSR_EXPORT_MAX_FILES: 1_000,
  DSR_EXPORT_MAX_ZIP_BYTES: 512 * 1024 * 1024,
  // The transaction of an export holds the lock of the request while the ZIP is streamed to the bucket
  DSR_EXPORT_TRANSACTION_TIMEOUT_MS: 15 * 60 * 1000,
  DSR_EXPORT_DOWNLOAD_URL_SECONDS: 5 * 60,
  DSR_EXPORT_FILENAME: 'data-export.zip',
  // The ZIP is encrypted (ZIP AES-256, Step 7.2-H2b-3c) with a password of this many random bytes, new for each request; it is kept sealed with the
  // credentials key, bound to the request, and handed to the person once, in the answer that spends their link (never in the mail)
  DSR_EXPORT_PASSWORD_BYTES: 24,
  DSR_EXPORT_PASSWORD_AAD_PREFIX: 'dsr-export-password:',
  // A password shorter than this is a mistake of the caller, never one made for the export; AES-256 is strength 3 of the ZIP library; the
  // deflate level of the entries
  DSR_EXPORT_MIN_PASSWORD_LENGTH: 16,
  DSR_EXPORT_ZIP_AES_STRENGTH: 3,
  DSR_EXPORT_ZIP_LEVEL: 6,
  // Requests the export sweep and the purge of expired exports take per store and per run
  DSR_EXPORT_BATCH: 10
} as const

// Why a file of the person is listed in the export but its bytes are not in the ZIP (`files.json`, field `reason`; read by the person, so
// they are fixed codes)
export const DsrExportFileReasons = {
  NOT_SCANNED_CLEAN: 'not_scanned_clean',
  NOT_AVAILABLE: 'not_available',
  OUTSIDE_STORE: 'outside_store'
} as const

// Where the closing notice of an ended request stands (what the review queue shows, derived from the row, never stored as a word):
// `none` = there is no address to tell (a request made by a team member with no mail), `pending` = the address is sealed and the mail not
// confirmed, `sent` = the mail processor confirmed it, `failed` = the person was NEVER told (the mail failed all its attempts, or the
// address did not open): the reviewer has to reach them another way
// The states and their words are the domain's: the browser reads them too
export { DsrNoticeStatuses, type DsrNoticeStatus }

export function dsrNoticeStatusOf(row: {
  noticeSentAt: Date | null
  noticeFailedAt: Date | null
  noticeQueuedAt?: Date | null
  notifyToEncrypted: Uint8Array | null
}): DsrNoticeStatus {
  if (row.noticeSentAt !== null) return DsrNoticeStatuses.SENT
  if (row.noticeFailedAt !== null && row.notifyToEncrypted === null) return DsrNoticeStatuses.FAILED
  // The sealed address is kept, or a mail was queued whose address was already cleared (rejection, cancellation, expiry): on its way, not confirmed
  if (row.notifyToEncrypted !== null || (row.noticeQueuedAt ?? null) !== null) {
    return DsrNoticeStatuses.PENDING
  }
  return DsrNoticeStatuses.NONE
}

// Why an export or a notice failed: the name of what went wrong, never a message
export const DsrFailureCodes = {
  ADDRESS_UNREADABLE: 'address_unreadable',
  MAIL_FAILED: 'mail_failed',
  // A notice that was queued and never confirmed nor failed
  MAIL_LOST: 'mail_lost',
  EXPORT_TOO_LARGE: 'export_too_large',
  EXPORT_FAILED: 'export_failed',
  // The export of a seller's data found the blind index incomplete (a purchase still to index): a partial file would pass for the whole of it
  EXPORT_INDEX_INCOMPLETE: 'export_index_incomplete',
  // A document of the seller has no clean file of its electronic document or of its representation yet: the export waits for it (the next night looks again)
  EXPORT_EVIDENCE_PENDING: 'export_evidence_pending'
} as const

// Platform-wide floors and ceilings. Tenant-configurable values live in RetentionSettings, and
// the effective window is RetentionSettings only (the v1.2 MVP has no plans).
export const DataRetentionPolicies = {
  CONVERSATIONS: { defaultDays: 730, configurable: true }, // Messages follow conversations
  MEDIA: { defaultDays: 365, configurable: true },
  // Tax: 10 years (Codigo Tributario art. 147). A label of the period, never a cutoff: ten calendar years are 3652 or 3653 days, so a
  // deletion uses `orderDocumentCutoff` (calendar years), not this number
  ORDERS: { defaultDays: 3650, configurable: false },
  AUDIT_LOGS_HOT: { defaultDays: 730, configurable: false }, // Then cold storage, TDD_05 §9.3
  // Not tax support (who looked at what): it keeps its own period, which the ten years of the books do not change
  AUDIT_LOGS_COLD: { defaultDays: 2555, configurable: false },
  ANALYTICS_EVENTS: { defaultDays: 395, configurable: true },
  SESSIONS: { defaultDays: 30, configurable: false },
  VERIFICATION_TOKENS: { defaultDays: 7, configurable: false },
  NOTIFICATIONS: { defaultDays: 90, configurable: true },
  WEBHOOK_DELIVERIES: { defaultDays: 30, configurable: false },
  EXPORTS: { defaultDays: 7, configurable: false },
  CUSTOMER_MERGES: { defaultDays: 30, configurable: false },
  // The rollup by the hour is a fine view of the recent past; the daily rollup (and its 800-day range) is what
  // answers the long questions, so the hours go after three months
  METRICS_HOURLY: { defaultDays: 90, configurable: false }
} as const

// The bounds of the windows live in the domain, where the web reads them too (the form of Settings → Data retention)
export { RetentionBounds, type RetentionField } from '@platform/core/domain'

// The resource of the audit entry of a change to the windows
export const RetentionResourceTypes = {
  RETENTION_SETTINGS: 'retention_settings',
  // The resource of the entry of a nightly run of the worker: the store of a retention run, the platform for the others
  STORE: 'store',
  PLATFORM: 'platform'
} as const

// The windows of a store that has no RetentionSettings row yet (a row is made with the store, so this is the
// guard against a store made by hand): the factory defaults of the table
export const RetentionDefaults = {
  conversationDays: DataRetentionPolicies.CONVERSATIONS.defaultDays,
  mediaDays: DataRetentionPolicies.MEDIA.defaultDays,
  analyticsDays: DataRetentionPolicies.ANALYTICS_EVENTS.defaultDays,
  notificationDays: DataRetentionPolicies.NOTIFICATIONS.defaultDays
} as const satisfies Record<RetentionField, number>

// The categories of the data of an erased customer, as its batch audit entries name them
export const ErasedDataCategory = {
  MESSAGES: 'messages',
  REVISIONS: 'revisions',
  CONVERSATION_NOTES: 'conversationNotes',
  NOTIFICATIONS: 'notifications',
  FILES: 'files'
} as const
export type ErasedDataCategoryName = (typeof ErasedDataCategory)[keyof typeof ErasedDataCategory]

// The categories of the retention run of a store, as its report and its audit entries name them
export const RetentionCategory = {
  CONVERSATIONS: 'conversations',
  MEDIA: 'media',
  ORDER_DOCUMENTS: 'orderDocuments',
  ANALYTICS_EVENTS: 'analyticsEvents',
  NOTIFICATIONS: 'notifications'
} as const
export type RetentionCategoryName = (typeof RetentionCategory)[keyof typeof RetentionCategory]

// The retention run of a store (TDD_05 §10.4): the hourly scheduler picks the stores whose local clock reads
// LOCAL_HOUR, and each category takes batches of BATCH_SIZE rows up to MAX_BATCHES of them, oldest first. A
// category that stops on a full batch says so in the log, and the next night takes the rest.
export const RetentionRun = {
  LOCAL_HOUR: 3,
  BATCH_SIZE: 500,
  MAX_BATCHES: 40,
  // A conversation takes its messages, revisions, reactions and files with it, so it goes in smaller batches (and a
  // batch the database refuses is retried one by one): the transaction must end inside TRANSACTION_TIMEOUT_MS
  CONVERSATION_BATCH_SIZE: 100,
  CONVERSATION_MAX_BATCHES: 100,
  TRANSACTION_TIMEOUT_MS: 60_000,
  // A batch of at least this many conversations that the database refuses all, one by one, is the database and not the rows
  SYSTEMIC_REFUSALS: 10,
  // Conversations tried alone whose audit entry is refused, in a row, before the category stops
  MAX_RECORD_REFUSALS_IN_A_ROW: 3,
  // Objects of the bucket deleted at the same time
  FILE_DELETE_CONCURRENCY: 10,
  // The stores read to make the jobs of an hour, a page at a time
  STORES_PAGE_SIZE: 500
} as const

// The platform cleanup of every day (TDD_05 §10.4): batches of BATCH_SIZE rows for each category, up to MAX_BATCHES
export const PlatformCleanup = {
  BATCH_SIZE: 500,
  MAX_BATCHES: 100,
  // Merges whose audit entry is refused, with none written between them, before the cleanup of merges stops
  MAX_RECORD_REFUSALS_IN_A_ROW: 3,
  // A verification token that was used is useless, and is deleted this long after it was used (an expired one, at once):
  // the day lets a person who opens a link twice, or a support check, still read what happened
  USED_TOKEN_GRACE_DAYS: 1,
  // An invitation that nobody accepted stays in the list of the team as expired (it is how the person is
  // invited again); it is deleted this long after it expired (MVP_TRIM_CHECKLIST §10 item 21). An accepted or
  // revoked one is the history of who joined and is not touched here
  EXPIRED_INVITATION_GRACE_DAYS: 30,
  // The record of the cookie banner (`cookie_consents`, TDD_05 §10.5) is the proof of what a browser said, and the choice it proves lasts at
  // most a year (`COOKIE_CONSENT_COOKIE_MAX_AGE_SECONDS`, then the banner asks again, which writes a new row): a row older than this is either
  // replaced by a newer one or from a visitor who never came back, and the address hash and the browser it holds are no longer worth keeping.
  // The newest row of a visitor goes with the rest once it is this old. PROPOSAL, NOT DECIDED: the sweep is OFF until the owner sets the window and turns on `COOKIE_CONSENT_RETENTION_ENABLED`;
  // two years, a year of choice plus a year for a complaint about it
  COOKIE_CONSENT_RETENTION_DAYS: 730,
  // A revoked plugin installation closes its webhook subscription with its last delivery; the cleanup clears the sealed secrets and the endpoint of
  // one that still holds them this long after it was revoked (the last delivery did not close it: a job lost, a write that failed)
  REVOKED_PLUGIN_SECRET_GRACE_DAYS: 1
} as const

// The cold export of the audit log (TDD_05 §9.3): whole calendar months that are entirely past the hot window, the
// oldest first, at most MAX_MONTHS_PER_RUN a run. A month is one object, so it is never written twice with
// different rows.
export const AuditColdExport = {
  HOT_DAYS: DataRetentionPolicies.AUDIT_LOGS_HOT.defaultDays,
  READ_BATCH: 1000,
  // One purge entry is written for each batch, so the batch is the most the function takes (5000)
  DELETE_BATCH: 5000,
  // The purge rule the database function writes in the audit entry of a purge (migration 20270121100000)
  PURGE_RULE: 'audit-cold-export',
  MAX_MONTHS_PER_RUN: 3,
  CONTENT_TYPE: 'application/gzip',
  // The most a month may hold its lock (the transaction that holds it). Past it the database ends the transaction and
  // the lock is let go; a process that dies lets it go at once, because the connection closes
  LOCK_TIMEOUT_MS: 2 * 60 * 60 * 1000,
  LOCK_MAX_WAIT_MS: 5_000
} as const

// What the viewer of the audit log may read of the cold parts (TDD_05 §9.3) in one request. The archive is read as a stream and
// only the page being asked for is kept in memory; these are the ceilings of the time and the bytes a request may spend on it.
// A request that reaches one is refused (never answered with a page that is short of entries it did not reach).
export const AuditColdRead = {
  // The prefix every object of the cold export lives under (`StorageKeys.auditArchive`)
  PREFIX: 'audit/',
  // Objects the listing of the prefix may return before the read gives up (pages of the bucket listing)
  MAX_LIST_PAGES: 20,
  // Parts (objects) one request may open
  MAX_PARTS: 120,
  // The bytes of the objects (gzipped) one request may read, and the bytes they may inflate to (a bomb guard)
  MAX_COMPRESSED_BYTES: 512 * 1024 * 1024,
  MAX_INFLATED_BYTES: 4 * 1024 * 1024 * 1024,
  // A line longer than this is not an audit entry of ours: the read stops instead of buffering it
  MAX_LINE_BYTES: 1024 * 1024,
  // The time one request may spend reading the archive
  MAX_READ_MS: 60_000
} as const

// The advisory lock of the cold export of one month: two runs of the same month (a job given again as stalled, two
// replicas, a hand-added job) never export it at the same time
export const auditColdExportLockKey = (year: number, month: number): string =>
  `audit-cold-export-${year}-${month}`

export const LegalBases = {
  CONSENT: 'consent',
  CONTRACT: 'contract',
  LEGAL_OBLIGATION: 'legal_obligation',
  LEGITIMATE_INTERESTS: 'legitimate_interests'
} as const

// What a `ConsentRecord` of a customer is for. Only the purposes the platform reads are named here.
export const ConsentPurposes = {
  // Messages about an order the customer placed (TDD_17 §4.7). They rest on the contract (`LegalBases.CONTRACT`), so having
  // no record is not a refusal; a record with `granted: false` is, and nothing is sent to that customer
  ORDER_MESSAGES: 'order_messages'
} as const
export type ConsentPurpose = (typeof ConsentPurposes)[keyof typeof ConsentPurposes]

// The legal basis of each purpose is a fact of the purpose, not a choice of whoever records the row: a body that named its
// own basis could write a "consent" for something that rests on the contract. The record takes it from here.
export const ConsentPurposeLegalBasis: Record<
  ConsentPurpose,
  (typeof LegalBases)[keyof typeof LegalBases]
> = {
  [ConsentPurposes.ORDER_MESSAGES]: LegalBases.CONTRACT
}

// Where a `ConsentRecord` came from (`ConsentRecord.source`). Only the team of the store records one today.
export const ConsentSources = {
  STAFF: 'staff'
} as const

// A customer's consent history is append-only (the latest row of a purpose is the current answer), so the list is a page of
// the newest rows, not the whole table.
export const ConsentListLimits = { MAX_ROWS: 100 } as const

// The categories, the policy version and the cookie of the choice live in the domain, in a file of their own (`@platform/core/cookie-consent`) and
// not in its barrel: the web reads them, and a barrel travels whole in the script of every page
export {
  ChoosableCookieCategories,
  type ChoosableCookieCategory,
  COOKIE_CONSENT_COOKIE_MAX_AGE_SECONDS,
  COOKIE_CONSENT_COOKIE_NAME,
  COOKIE_POLICY_VERSION,
  CookieCategories
} from '@platform/core/cookie-consent'

export const CookieConsentLimits = {
  // The id the browser makes for itself (a random UUID): the length of one, with room for the dashes
  VISITOR_ID_LENGTH: 36,
  USER_AGENT_MAX_LENGTH: 512
} as const

// The key that hashes the address of a visitor in `CookieConsent.ipHash` (a `ConsentHashKey`, see `consent-hash.ts`): `CONSENT_HASH_KEY`, or one
// derived from the signing secret where none is set. Made by `CompliancePlatformModule`; the token lives here so that what uses it imports no env.
export const COOKIE_CONSENT_HASH_KEY = Symbol('COOKIE_CONSENT_HASH_KEY')

// The key of the blind index of the seller of a purchase from an excluded subject (a `SellerIndexKey`, see `seller-index.ts`): `SELLER_INDEX_KEY`,
// or one derived from the signing secret where none is set (a deployed environment is refused without it). Made by `CompliancePlatformModule`.
export const SELLER_INDEX_KEY = Symbol('SELLER_INDEX_KEY')

// Whether the daily cleanup deletes the old answers to the cookie banner (`COOKIE_CONSENT_RETENTION_ENABLED`, off by default): the sweep
// destroys evidence of consent for good, so the owner decides the window and turns it on. Made by `CompliancePlatformModule`.
export const COOKIE_CONSENT_RETENTION_ENABLED = Symbol('COOKIE_CONSENT_RETENTION_ENABLED')

// What the public flow of data requests needs from the validated env, derived once (`CompliancePlatformModule`): whether it is on, the key
// that hashes an address, and the key that seals the job of the intake
export const DSR_CONFIG = Symbol('DSR_CONFIG')
export interface DsrConfig {
  enabled: boolean
  hashKey: string
  encryptionKeyHex: string
  // The key before a rotation, while one is on: what was sealed with it still opens until the re-seal reaches it (Step 7.3-S11c)
  previousEncryptionKeyHex?: string
}

// The page of the web app that confirms a data request, and the key of the fragment that carries the token (the browser never sends a fragment
// to a server, so the token stays out of access logs)
export const DSR_VERIFY_WEB_PATH = AppPaths.dsrVerify
export { DSR_VERIFY_FRAGMENT_KEY }
// The page of the web app that hands over the file of an access or portability request, and the key of the fragment that carries its token
export const DSR_EXPORT_WEB_PATH = AppPaths.dsrExport
export { DSR_EXPORT_FRAGMENT_KEY }

// What a data subject request is called where a text is needed (the kind of resource of an audit entry, who the request is about), and why
// the flow itself closes a request. Never typed at a call site (rule 1).
export const DsrResourceTypes = {
  REQUEST: 'data_subject_request',
  FORM_KEY: 'dsr_form_key',
  // The erasure of the sellers whose retention ended: the entry names the organization and counts, never a seller (DSR-seller PR 3)
  SELLER_RETENTION: 'excluded_subject_seller_retention'
} as const
// Who opened the file of an export, for the audit entry: the person with the link of their mail (a reviewer's own request has no such mark)
// How a file of an export reached whoever received it: the person's own link of the closing mail, or a reviewer of the organization (the data
// request of a seller of an excluded-subject purchase has no mail: the reviewer hands the file over by another channel)
export const DsrExportDownloadVia = { PERSON_LINK: 'person_link', REVIEWER: 'reviewer' } as const
export const DsrSubjectTypes = {
  CUSTOMER: 'customer',
  // A person who is neither a customer nor a user: the seller of a purchase from an excluded subject
  EXCLUDED_SUBJECT_SELLER: 'excluded_subject_seller'
} as const
export const DsrRejectionReasons = {
  VERIFICATION_MAIL_NOT_QUEUED: 'verification_mail_not_queued',
  // The link of the mail was never used before it expired
  VERIFICATION_EXPIRED: 'verification_expired',
  // A reviewer decided it; what they wrote is in the notes of the request, never in the audit log
  REVIEWER_DECISION: 'reviewer_decision'
} as const

// Why the sweep gave an approved erasure back to the review queue: nobody was erased by this move (the audit entry and the failure code carry it)
export const DsrErasureReturnReasons = {
  SUBJECT_CHANGED: 'subject_changed',
  BLOCKED_BY_OPEN_WORK: 'blocked_by_open_work',
  // A merge into one of the customers can still be undone: the erasure waits for the reviewer
  UNDOABLE_MERGE: 'undoable_merge',
  ATTEMPTS_EXHAUSTED: 'attempts_exhausted'
} as const
export type DsrErasureReturnReason =
  (typeof DsrErasureReturnReasons)[keyof typeof DsrErasureReturnReasons]

// What the closing notice of a data request says happened (the `outcome` of the `dsr-result` mail)
export const DsrResultOutcomes = {
  COMPLETED: 'completed',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled'
} as const
export type DsrResultOutcome = (typeof DsrResultOutcomes)[keyof typeof DsrResultOutcomes]
