import { MetricNames, type MetricName } from '@platform/core/metrics'

export type MetricKind = 'counter' | 'gauge' | 'histogram'

export interface MetricDefinition {
  kind: MetricKind
  help: string
  // Bounded values only: never a customer id, a message id or free text
  labels: readonly string[]
  buckets?: readonly number[]
}

const SECONDS_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

// One definition per MetricNames entry: the Record type fails the compilation when a name has none.
// Labels and buckets are the ones TDD_04 §2 and TDD_07 §1 show; the rest follow the same rule and
// are listed in MVP_TRIM_CHECKLIST.md for review.
export const MetricDefinitions: Record<MetricName, MetricDefinition> = {
  [MetricNames.HTTP_REQUESTS_TOTAL]: {
    kind: 'counter',
    help: 'HTTP requests served',
    labels: ['method', 'route', 'status_code']
  },
  [MetricNames.HTTP_REQUEST_DURATION]: {
    kind: 'histogram',
    help: 'HTTP request duration in seconds',
    labels: ['method', 'route', 'status_code'],
    buckets: SECONDS_BUCKETS
  },

  [MetricNames.CONVERSATIONS_CREATED]: {
    kind: 'counter',
    help: 'Conversations created',
    labels: ['store_id', 'channel_type']
  },
  [MetricNames.CONVERSATIONS_RESOLVED]: {
    kind: 'counter',
    help: 'Conversations resolved',
    labels: ['store_id']
  },
  [MetricNames.MESSAGES_RECEIVED]: {
    kind: 'counter',
    help: 'Inbound messages received',
    labels: ['channel_type']
  },
  [MetricNames.MESSAGES_SENT]: {
    kind: 'counter',
    help: 'Outbound messages sent',
    labels: ['channel_type', 'status']
  },
  [MetricNames.MESSAGE_SEND_DURATION]: {
    kind: 'histogram',
    help: 'Time to send a message through a channel',
    labels: ['channel_type', 'message_type'],
    buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10]
  },
  [MetricNames.ORDERS_CREATED]: {
    kind: 'counter',
    help: 'Total orders created',
    labels: ['store_id', 'status', 'payment_method']
  },
  [MetricNames.ORDER_VALUE]: {
    kind: 'histogram',
    help: 'Value of the orders created, in USD',
    labels: ['store_id'],
    buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 5000]
  },
  [MetricNames.ORDER_MESSAGES_FAILED_TOTAL]: {
    kind: 'counter',
    help: 'Order messages that could not be sent to the customer',
    labels: ['store_id']
  },

  [MetricNames.INVENTORY_RECONCILIATION_MISMATCHES]: {
    kind: 'counter',
    help: 'Stock levels that did not match the movement ledger in the daily reconciliation',
    labels: ['store_id']
  },

  [MetricNames.FINANCE_UNPOSTED_SOURCES]: {
    kind: 'gauge',
    help: 'Sources with no entry in the books that the daily sweep found (queued again), plus the failures still open',
    labels: ['organization_id']
  },
  [MetricNames.FINANCE_POSTING_FAILURES]: {
    kind: 'counter',
    help: 'Automatic entries the books could not post and a person must fix',
    labels: ['reason']
  },
  [MetricNames.FINANCE_FISCAL_FINDINGS]: {
    kind: 'gauge',
    help: 'What the last daily check of the fiscal documents left, by kind: sales with no document or credit notes the lifecycle could not make, documents left in the queue and documents that disagree with their entry',
    labels: ['organization_id', 'kind']
  },
  [MetricNames.WORKER_ROLE_BYPASSES_RLS]: {
    kind: 'gauge',
    help: 'One when the database role the worker connects with can skip row-level security, zero when it cannot: with WORKER_RLS_CONTEXT on, one stops the worker from starting',
    labels: []
  },
  [MetricNames.PLATFORM_CREDENTIALS_KEY_OK]: {
    kind: 'gauge',
    help: 'One when the key of the credentials this process started with is the one that sealed what the platform holds (or a rotation of the key is on), zero when it is a different key: with zero every sealed connection would open to nothing, and the readiness of the process is red',
    labels: []
  },
  [MetricNames.STORAGE_BUCKET_PROTECTION_GAP]: {
    kind: 'gauge',
    help: 'One for each protection (encryption at rest, versioning) the bucket does not show as on when the api starts, zero when it does: any non-zero value in a deployed environment is a configuration to fix',
    labels: ['protection']
  },
  [MetricNames.FINANCE_BALANCE_MISMATCHES]: {
    kind: 'gauge',
    help: 'Balances by account and period that do not match the sum of their lines in the last daily check: any non-zero value is an incident',
    labels: ['organization_id']
  },
  [MetricNames.FINANCE_BOOKS_FINDINGS]: {
    kind: 'gauge',
    help: 'What the last daily read-only check of the books counted, by kind: carriers (not cents) whose receivable differs from their open guides, statement lines with no match, fiscal documents queued or rejected, credit notes with no return, paid orders with no entry of the advance',
    labels: ['organization_id', 'kind']
  },
  [MetricNames.FINANCE_SURPLUS_HOLDS_PENDING]: {
    kind: 'gauge',
    help: 'Surpluses of cash on delivery that a confirmed remittance reported over what its guides were expected to bring and that nobody has decided yet: they are not in the books until a person approves them',
    labels: ['organization_id']
  },
  [MetricNames.FINANCE_CHAIN_BREAKS]: {
    kind: 'gauge',
    help: 'One while the last weekly check of the hash chain found the journal altered, zero when it passes: any non-zero value is an incident',
    labels: ['organization_id']
  },

  [MetricNames.SHIPMENTS_CREATED_TOTAL]: {
    kind: 'counter',
    help: 'Shipments created',
    labels: ['carrier']
  },
  [MetricNames.SHIPMENT_CARRIER_ERRORS_TOTAL]: {
    kind: 'counter',
    help: 'Errors returned by a carrier',
    labels: ['carrier', 'code']
  },
  [MetricNames.SHIPMENT_UNKNOWN_STATUS_TOTAL]: {
    kind: 'counter',
    help: 'Carrier status codes that matched no mapping',
    labels: ['carrier']
  },
  [MetricNames.PICKUPS_REQUESTED_TOTAL]: {
    kind: 'counter',
    help: 'Pickups requested from a carrier',
    labels: ['carrier']
  },

  [MetricNames.AUTH_FAILURES]: {
    kind: 'counter',
    help: 'Failed authentication attempts',
    labels: ['reason']
  },
  [MetricNames.PERMISSION_DENIALS]: {
    kind: 'counter',
    help: 'Requests refused for a missing permission',
    labels: ['permission']
  },
  [MetricNames.TENANT_VIOLATIONS]: {
    kind: 'counter',
    help: "Requests that attempted to reach another tenant's data",
    labels: ['resource']
  },
  [MetricNames.AUDIT_WRITE_FAILURES]: {
    kind: 'counter',
    help: 'Audit entries that could not be written (a failed write, or a full queue)',
    labels: ['reason']
  },
  [MetricNames.RATE_LIMIT_HITS]: {
    kind: 'counter',
    help: 'Requests refused by a rate limit',
    labels: ['throttler']
  },
  [MetricNames.RATE_LIMIT_BUDGET_USAGE]: {
    kind: 'histogram',
    help: 'Share of the budget of a person already spent in the window when a request was counted, by throttler',
    labels: ['throttler'],
    buckets: [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 1]
  },

  [MetricNames.QUEUE_DEPTH]: {
    kind: 'gauge',
    help: 'Number of jobs in queue by state',
    labels: ['queue', 'state']
  },
  [MetricNames.QUEUE_PROCESSED]: {
    kind: 'counter',
    help: 'Jobs processed',
    labels: ['queue', 'job']
  },
  [MetricNames.QUEUE_FAILED]: {
    kind: 'counter',
    help: 'Jobs that failed',
    labels: ['queue', 'job']
  },
  [MetricNames.QUEUE_PROCESSING_DURATION]: {
    kind: 'histogram',
    help: 'Time a job took to process, in seconds',
    labels: ['queue', 'job'],
    buckets: [0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 120]
  },

  [MetricNames.WEB_PUSH_ATTEMPTS]: {
    kind: 'counter',
    help: 'Web pushes to one browser, by outcome: delivered, gone, retry or one of the refused outcomes',
    labels: ['outcome']
  },
  [MetricNames.AV_CLEANING]: {
    kind: 'counter',
    help: 'Video and audio files seen by the cleaning of their metadata, by result: cleaned, not_cleanable (kept as it came, whatever the reason) or av_unavailable (the last counts last attempts that failed, not files)',
    labels: ['result']
  },
  [MetricNames.CHANNEL_WEBHOOK_RECEIVED]: {
    kind: 'counter',
    help: 'Channel webhooks received',
    labels: ['channel_type']
  },
  [MetricNames.WEBHOOK_DISPATCH_LOST]: {
    kind: 'counter',
    help: 'Webhook deliveries never queued: no_store counts events, read_failed counts failed reads (webhooks or plugin installations of one event), queue_failed counts jobs',
    labels: ['reason']
  },
  [MetricNames.CHANNEL_WEBHOOK_REJECTED]: {
    kind: 'counter',
    help: 'Channel webhooks rejected',
    labels: ['channel_type', 'reason']
  },
  [MetricNames.CARRIER_WEBHOOK_RECEIVED]: {
    kind: 'counter',
    help: 'Carrier webhooks received with a good signature',
    labels: ['carrier']
  },
  [MetricNames.CARRIER_WEBHOOK_REJECTED]: {
    kind: 'counter',
    help: 'Carrier webhooks rejected (unreadable address, unknown or disconnected connection, bad signature, body too large)',
    labels: ['reason']
  },
  [MetricNames.NOTIFICATION_UNSUBSCRIBE_REJECTED]: {
    kind: 'counter',
    help: 'One-click unsubscribe requests that changed nothing, by reason (token that does not verify, no token, person gone, per-token rate limit; the per-address limit is the guard of the route and is not counted here)',
    labels: ['reason']
  },
  [MetricNames.CHANNEL_API_ERRORS]: {
    kind: 'counter',
    help: 'Errors returned by a channel API',
    labels: ['channel_type', 'code']
  },
  [MetricNames.CHANNEL_CONNECTIONS_ACTIVE]: {
    kind: 'gauge',
    help: 'Active channel connections',
    labels: ['channel_type']
  },
  [MetricNames.PLUGIN_EVENT_REJECTED]: {
    kind: 'counter',
    help: 'Events of a remote channel plugin that the platform dropped',
    labels: ['reason']
  },

  [MetricNames.WORKER_JOB_SUBJECT_MISSING]: {
    kind: 'counter',
    help: 'Jobs whose subject row was not found for the store of the job',
    labels: ['job']
  },
  [MetricNames.WORKER_JOB_LOCK_TIMEOUT]: {
    kind: 'counter',
    help: 'Attempts of a job that the database ended because a lock was not granted in time (55P03); the queue retries them while the job has attempts left',
    labels: ['queue', 'job']
  },
  [MetricNames.EXPORT_FILE_DISCARD_FAILED]: {
    kind: 'counter',
    help: 'Files of an export that the bucket refused to delete; the row keeps the key until a sweep deletes the file',
    labels: ['stage']
  },
  [MetricNames.WEBHOOK_DELIVERIES]: {
    kind: 'counter',
    help: 'Outbound webhook deliveries, of a store or of a plugin',
    labels: ['target', 'success']
  },
  [MetricNames.WEBHOOK_GONE_BEHIND_POLICY]: {
    kind: 'counter',
    help: 'Deliveries of a webhook or plugin installation deleted meanwhile, whose log row the policy refused (row-level security on only; the foreign key case is not counted)',
    labels: ['target']
  },
  [MetricNames.EMAILS_SENT]: {
    kind: 'counter',
    help: 'Emails sent',
    labels: ['template', 'status']
  },
  [MetricNames.INBOUND_EVENTS_DROPPED]: {
    kind: 'counter',
    help: 'Events of a channel plugin left out before the queue because they do not fit the event schema',
    labels: ['reason']
  },

  [MetricNames.WEBSOCKET_CONNECTIONS]: {
    kind: 'gauge',
    help: 'Active WebSocket connections',
    labels: ['store_id']
  },
  [MetricNames.WEBSOCKET_EVENTS_EMITTED]: {
    kind: 'counter',
    help: 'Realtime events emitted',
    labels: ['event']
  },

  [MetricNames.CACHE_HITS]: {
    kind: 'counter',
    help: 'Cache hits',
    labels: ['namespace']
  },
  [MetricNames.CACHE_MISSES]: {
    kind: 'counter',
    help: 'Cache misses',
    labels: ['namespace']
  },

  [MetricNames.DB_QUERY_DURATION]: {
    kind: 'histogram',
    help: 'Database query duration in seconds',
    labels: ['model', 'operation'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]
  }
}
