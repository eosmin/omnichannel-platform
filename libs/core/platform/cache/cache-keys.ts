// Namespaced by entity. Always functions, never template literals at call sites. Every key that
// holds tenant data carries the storeId (or organizationId) in the key.
export const CacheKeys = {
  store: {
    settings: (storeId: string) => `store:${storeId}:settings`,
    // What the store chose in Settings -> Preferences (StoreSettings.preferences), already read with its defaults
    preferences: (storeId: string) => `store:${storeId}:preferences`,
    agents: (storeId: string) => `store:${storeId}:agents`,
    products: (storeId: string) => `store:${storeId}:products`,
    tags: (storeId: string) => `store:${storeId}:tags`,
    snippets: (storeId: string) => `store:${storeId}:snippets`,
    routing: (storeId: string) => `store:${storeId}:routing`,
    organizationId: (storeId: string) => `store:${storeId}:org_id`
  },

  conversation: {
    byId: (storeId: string, convId: string) => `store:${storeId}:conv:${convId}`,
    counts: (storeId: string) => `store:${storeId}:conv:counts`
  },

  customer: {
    profile: (storeId: string, customerId: string) => `store:${storeId}:customer:${customerId}`,
    byIdentity: (storeId: string, channelType: string, identity: string) =>
      `store:${storeId}:customer:identity:${channelType}:${identity}`,
    orders: (storeId: string, customerId: string) =>
      `store:${storeId}:customer:${customerId}:orders`
  },

  // A widget session (TDD_10 §7): keyed by the sha256 of the token, so the token itself is never at rest,
  // and the counters of sessions opened and requests asked, which live a minute from the first one
  pluginWidget: {
    session: (storeId: string, tokenHash: string) =>
      `store:${storeId}:plugin-widget:session:${tokenHash}`,
    // How many sessions one person opened for one installation in the last minute
    sessionOpens: (storeId: string, userId: string, installationId: string) =>
      `store:${storeId}:plugin-widget:opens:${userId}:${installationId}`,
    // What one person asked through the bridge for one installation in the last minute, whatever the session
    bridgeRequests: (storeId: string, userId: string, installationId: string) =>
      `store:${storeId}:plugin-widget:requests:${userId}:${installationId}`
  },

  // The places of the reports of Finance that one organization is reading right now (a sorted set of tokens scored by their last sign of life)
  financeReports: {
    readSlots: (organizationId: string) =>
      `organization:${organizationId}:finance-reports:read-slots`,
    // The files of the journal being sent (a client-paced download has its own cap, apart from the reads)
    streamSlots: (organizationId: string) =>
      `organization:${organizationId}:finance-reports:stream-slots`
  },

  agent: {
    convCount: (storeId: string, agentId: string) => `store:${storeId}:agent:${agentId}:conv:count`,
    permissions: (userId: string, storeId: string) => `perms:${userId}:${storeId}`
  },

  // How many refusals of one user were written to the audit log this minute (the budget that keeps a
  // prober from filling the table)
  audit: {
    denialBudget: (userId: string, action: string) => `audit:denials:${userId}:${action}`,
    // The refusals of the plugin API: one entry per installation and reason in a window; for the keys no installation owns, one per
    // address and a counter shared by all
    pluginDenial: (installationId: string, reason: string) =>
      `audit:plugin-denials:${installationId}:${reason}`,
    pluginDenialAddress: (address: string) => `audit:plugin-denials:address:${address}`,
    pluginDenialAnonymous: 'audit:plugin-denials:anonymous'
  },

  realtime: {
    // How many handshakes of one user were tried this minute (the budget that keeps a loop from
    // costing a database read each)
    handshakes: (userId: string) => `realtime:handshakes:${userId}`,
    // The same, for one address, counted before the token is looked at
    addressHandshakes: (address: string) => `realtime:handshakes:address:${address}`
  },

  // Signed upload urls asked for in the current hour (`bucket` is the hour), and who asked for each
  upload: {
    storeQuota: (storeId: string, bucket: number) => `store:${storeId}:upload-urls:${bucket}`,
    userQuota: (storeId: string, userId: string, bucket: number) =>
      `store:${storeId}:user:${userId}:upload-urls:${bucket}`,
    requester: (storeId: string, mediaId: string) => `store:${storeId}:upload:${mediaId}:requester`,
    // The avatar urls of one person in the hour: an avatar has no store, so no store's counter
    avatarQuota: (userId: string, bucket: number) => `user:${userId}:avatar-upload-urls:${bucket}`
  },

  // Uploads of a web widget visitor: what the api recorded when it signed the url (the visitor, the
  // file and its declared type and size), and the signed urls asked for in the current hour
  widgetUpload: {
    record: (storeId: string, uploadId: string) => `store:${storeId}:widget-upload:${uploadId}`,
    // The message an upload was sent with: a file belongs to one message
    claim: (storeId: string, uploadId: string) =>
      `store:${storeId}:widget-upload:${uploadId}:claim`,
    visitorQuota: (siteKey: string, visitorId: string, bucket: number) =>
      `widget:${siteKey}:visitor:${visitorId}:upload-urls:${bucket}`,
    siteQuota: (siteKey: string, bucket: number) => `widget:${siteKey}:upload-urls:${bucket}`
  },

  // Where the cleanup of stray media stopped listing the bucket, for the next run
  mediaCleanup: {
    cursor: () => 'media-cleanup:cursor',
    // The same for the files of the users (avatars), which sit outside `stores/`
    avatarCursor: () => 'media-cleanup:avatar-cursor'
  },

  eventsBridge: {
    // Set by the one api instance that takes an event of the bridge (every instance hears it)
    taken: (eventId: string) => `events-bridge:taken:${eventId}`
  },

  presence: {
    store: (storeId: string) => `presence:store:${storeId}`, // SET of userIds
    sockets: (storeId: string, userId: string) =>
      `presence:store:${storeId}:user:${userId}:sockets`, // ZSET of socket ids, scored by their last heartbeat (ms)
    lastActivity: (storeId: string, userId: string) =>
      `presence:store:${storeId}:user:${userId}:last_activity`
  },

  product: {
    byId: (storeId: string, productId: string) => `store:${storeId}:product:${productId}`,
    search: (storeId: string, queryHash: string) => `store:${storeId}:products:search:${queryHash}`,
    // The sum of available stock across the store's warehouses (TDD_16 §5)
    inventory: (storeId: string, productId: string) =>
      `store:${storeId}:product:${productId}:inventory`
  },

  channel: {
    connection: (pluginId: string, connectionId: string) =>
      `channel:${pluginId}:conn:${connectionId}`, // -> storeId + connection row
    capabilities: (pluginId: string) => `channel:${pluginId}:capabilities`,
    // The failed health checks in a row of a connection of a remote plugin (TDD_10 §6.7.7); the id is the connection row's, and the key
    // lives an hour, so a plugin that stops being asked does not keep a count for ever
    healthFailures: (connectionRowId: string) => `channel:health:failures:${connectionRowId}`,
    // "Connect with Facebook" (Step 7.8). Not tenant keys: the callback arrives from the provider with no
    // store, so the store, the user and the plugin are in the VALUE, read once from here and removed. The
    // arguments are the SHA-256 (hex) of the state and of the session id, never the values themselves:
    // a copy of Redis must not hold an address that still works. The prefix is `oauth:`, not `channel:`, because
    // every `channel:<pluginId>:*` key belongs to a plugin and a plugin may be called `oauth`.
    oauthState: (stateDigest: string) => `oauth:channel:state:${stateDigest}`,
    oauthSession: (sessionDigest: string) => `oauth:channel:session:${sessionDigest}`
  },

  // The counts of the public form of data requests (Step 7.2-H1), per UTC day: one by the keyed hash of the address, one by the hash of the
  // public key of the store. Never the address or the key themselves
  dsr: {
    intakeEmailDay: (emailHash: string, day: string) => `dsr:intake:email:${emailHash}:${day}`,
    intakeStoreDay: (storeKeyHash: string, day: string) => `dsr:intake:store:${storeKeyHash}:${day}`
  },

  // The count of the public one-click unsubscribe by the hash of the token it presented (never the token itself: a key travels in logs)
  unsubscribe: {
    tokenWindow: (tokenHash: string) => `unsubscribe:token:${tokenHash}`
  },

  plugin: {
    manifest: (pluginId: string) => `plugin:${pluginId}:manifest`,
    installation: (storeId: string, pluginId: string) => `store:${storeId}:plugin:${pluginId}`,
    // The one-time code of an install, under the SHA-256 of the code (a copy of Redis holds no code that still works). Not a
    // tenant key: the plugin that exchanges it has no store header, so the installation is in the value.
    setupCode: (codeDigest: string) => `plugin:setup:${codeDigest}`,
    // The digest of the code that is live for an installation, so that a new code voids the old one
    setupCodeOf: (installationId: string) => `plugin:setup-of:${installationId}`,
    // Events a remote channel plugin reported in the current minute (TDD_10 §6.7.5, the ceiling of 3000 a minute), by installation
    channelEventsWindow: (installationId: string) => `plugin:channel-events:${installationId}`,
    // The deliveries a plugin installation started in the last 24 hours (`limits.maxWebhooksPerDay`): a sorted set of delivery ids
    // scored by the instant they started
    webhookDay: (installationId: string) => `plugin:webhook-day:${installationId}`,
    // A `customer_typing` of a remote channel is passed on at most once per conversation every 2 seconds
    channelTyping: (conversationId: string) => `plugin:channel-typing:${conversationId}`
  },

  rateLimit: (subject: string, endpoint: string) => `rl:${subject}:${endpoint}`,
  lock: (name: string) => `lock:${name}`,

  // The access token of a carrier connection whose API hands out tokens (Step 4.15), shared by the api and the worker. Tenant
  // data: the key carries the store, and the value is a secret that expires with the carrier's own token
  carrier: {
    accessToken: (storeId: string, connectionId: string) =>
      `store:${storeId}:carrier:${connectionId}:access_token`,
    // The places the carrier lists under one parent (`null`: the top level), kept a day. The parent id of the request is limited to
    // the characters of `carrierLocationParentIdSchema` before it reaches here
    locations: (storeId: string, connectionId: string, parentId: string | null) =>
      `store:${storeId}:carrier:${connectionId}:locations:${parentId === null ? 'top' : `parent:${parentId}`}`,
    // Every list of places of the connection: dropped together when its credentials change
    locationsScope: (storeId: string, connectionId: string) =>
      `carrier-locations:${storeId}:${connectionId}`
  },

  // A login the authority of a fiscal provider refused, under the prefix of the environment and a keyed fingerprint of the login (never the password
  // nor a plain hash of it), shared by the api and the workers (Step 4B.7c-3 debt (c))
  fiscal: {
    loginRefused: (environmentPrefix: string, fingerprint: string) =>
      `${environmentPrefix}:fiscal:login-refused:${fingerprint}`,
    // The turn to send a login of those credentials: one process at a time (it ends by itself)
    loginTurn: (environmentPrefix: string, fingerprint: string) =>
      `${environmentPrefix}:fiscal:login-turn:${fingerprint}`
  },

  // What the pickup scheduler has done for a connection on a day of the store (TDD_17 §4.10): the cutoff reminder is raised once, and
  // the guides of an `autoPickup` run are asked for once, however many times the minute job looks again
  pickup: {
    cutoffReminder: (connectionId: string, day: string) =>
      `pickup:cutoff-reminder:${connectionId}:${day}`,
    autoRun: (connectionId: string, day: string) => `pickup:auto-run:${connectionId}:${day}`,
    // One evaluation per minute, whatever the retention of the queue
    evaluation: (minute: number) => `pickup:evaluation:${minute}`
  },

  // Patterns for bulk invalidation: use with delPattern()
  patterns: {
    storeAll: (storeId: string) => `store:${storeId}:*`,
    conversationAll: (storeId: string) => `store:${storeId}:conv:*`,
    productSearchAll: (storeId: string) => `store:${storeId}:products:search:*`
  }
} as const

// What a group of entries is dropped by (CacheService.invalidateScope): the generation of a scope moves and every entry
// that names it becomes a miss, and a read that was loading when it moved is not stored as current. Every scope of a
// tenant carries the storeId, so a change in one store can never drop what another store cached.
export const CacheScopes = {
  storeTags: (storeId: string) => `scope:store:${storeId}:tags`,
  storeSnippets: (storeId: string) => `scope:store:${storeId}:snippets`,
  storePreferences: (storeId: string) => `scope:store:${storeId}:preferences`,
  // What a user may do in a store (TenantContextService): everybody in the store, and one member
  tenantStore: (storeId: string) => `tenant:${storeId}`,
  tenantMember: (userId: string, storeId: string) => `tenant:${storeId}:${userId}`
} as const

// The label of the hit and miss counters: one short fixed name per kind of cached read, never a key or an id
export const CacheNamespaces = {
  TENANT_CONTEXT: 'tenant-context',
  STORE_TAGS: 'store-tags',
  STORE_SNIPPETS: 'store-snippets',
  STORE_PREFERENCES: 'store-preferences'
} as const

// Search queries are hashed (sha1(query.toLowerCase().trim())) before becoming part of a key:
// raw user input never lands in a Redis key.

export const CacheTTL = {
  VERY_SHORT: 30, // Permissions, counts
  SHORT: 60, // Search results
  MEDIUM: 300, // Store settings
  LONG: 3600, // Plugin manifests
  VERY_LONG: 86400 // Rarely-changing reference data
} as const
