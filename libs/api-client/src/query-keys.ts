import type { ChannelId, ConversationStatus, CustomerTimelineType } from '@platform/core/domain'
import type { GalleryType } from '@platform/core/storage'

// What narrows the list (the filters of TDD_09 §2); the cursor is not part of a key. `assigned` is
// `me`, `unassigned` or the id of a member (ConversationAssignedFilters).
export interface ConversationFilters {
  assigned?: string
  status?: ConversationStatus
  channelType?: ChannelId
  tagId?: string
}

export interface AnalyticsRequestKey {
  metric: string
  granularity: string
  from: string
  to: string
  dimension?: string
}

// TanStack Query keys are constants, built the same way as CacheKeys. Realtime invalidation
// (TDD_06 §3) and mutations import them; nobody writes ['conversations', storeId] inline.
// Store-scoped keys carry the storeId; the organization-scoped ones (warehouses, transfers, counts) are
// keyed by the store the request goes through, because the api reads the organization from X-Store-Id.
export const QueryKeys = {
  conversations: {
    all: (storeId: string) => ['conversations', storeId] as const,
    list: (storeId: string, filters: ConversationFilters) =>
      ['conversations', storeId, 'list', filters] as const,
    byId: (storeId: string, id: string) => ['conversations', storeId, id] as const,
    counts: (storeId: string) => ['conversations', storeId, 'counts'] as const
  },
  analytics: {
    all: (storeId: string) => ['analytics', storeId] as const,
    // One series: the request is part of the key, so two periods (the one asked and the one before) are two entries
    metrics: (storeId: string, request: AnalyticsRequestKey) =>
      ['analytics', storeId, 'metrics', request] as const,
    myPerformance: (storeId: string) => ['analytics', storeId, 'my-performance'] as const,
    reports: (storeId: string) => ['analytics', storeId, 'reports'] as const,
    search: (storeId: string, days: number) => ['analytics', storeId, 'search', days] as const
  },
  messages: {
    all: (storeId: string) => ['messages', storeId] as const,
    thread: (storeId: string, conversationId: string) =>
      ['messages', storeId, conversationId] as const,
    // Under the thread key: whatever makes the thread stale makes its origins stale too
    origins: (storeId: string, conversationId: string) =>
      ['messages', storeId, conversationId, 'origins'] as const,
    // Also under the thread key: a message of the customer opens the window again
    // Read on demand by a dialog, not part of the thread: the kept text is audited on each read
    deletedContent: (storeId: string, messageId: string) =>
      ['messages', storeId, 'deleted-content', messageId] as const,
    revisions: (storeId: string, messageId: string) =>
      ['messages', storeId, 'revisions', messageId] as const,
    window: (storeId: string, conversationId: string) =>
      ['messages', storeId, conversationId, 'window'] as const
  },
  tags: {
    all: (storeId: string) => ['tags', storeId] as const
  },
  customers: {
    all: (storeId: string) => ['customers', storeId] as const,
    byId: (storeId: string, id: string) => ['customers', storeId, id] as const,
    // The page of the customers page, by search text
    list: (storeId: string, q: string) => ['customers', storeId, 'list', q] as const,
    // Under the customer: whatever makes the customer stale makes its activity stale too
    timeline: (storeId: string, id: string, type: CustomerTimelineType | 'all') =>
      ['customers', storeId, id, 'timeline', type] as const,
    conversations: (storeId: string, id: string) =>
      ['customers', storeId, id, 'conversations'] as const,
    // The orders tab, by its status filter ('all' | a state): a merge moves the orders, so it goes stale with the customer
    orders: (storeId: string, id: string, status: string) =>
      ['customers', storeId, id, 'orders', status] as const,
    // The gallery under a tab and a search: a merge moves the files, so it goes stale with the customer
    media: (storeId: string, id: string, type: GalleryType, q: string) =>
      ['customers', storeId, id, 'media', type, q] as const,
    // Outside the root of the customers on purpose: the merge makes every customer stale, and the
    // preview of a merge that just ran must not be read again (the absorbed customer is gone)
    mergePreview: (storeId: string, id: string, absorbedId: string) =>
      ['customer-merge-preview', storeId, id, absorbedId] as const
  },
  products: {
    all: (storeId: string) => ['products', storeId] as const,
    // The page of the catalog, by the active filter ('all' | 'active' | 'archived')
    list: (storeId: string, filter: string) => ['products', storeId, 'list', filter] as const,
    // Under the product: whatever makes the product stale makes its variants and its pictures stale too
    byId: (storeId: string, id: string) => ['products', storeId, id] as const,
    images: (storeId: string, id: string) => ['products', storeId, id, 'images'] as const,
    // The autocomplete: by text, and by whether archived products may answer (a filter of the page)
    search: (storeId: string, q: string, includeArchived: boolean) =>
      ['products', storeId, 'search', q, includeArchived] as const
  },
  // The search (Step 5.1): the palette and the results page, by text and, on the page, by kind of thing
  search: {
    all: (storeId: string) => ['search', storeId] as const,
    // A passive search (the palette's) is not the same request as the page's: it is not counted, so the page asks again
    global: (storeId: string, q: string, passive = false) =>
      ['search', storeId, 'global', q, passive] as const,
    scoped: (storeId: string, scope: string, q: string) =>
      ['search', storeId, 'scoped', scope, q] as const
  },
  orders: {
    all: (storeId: string) => ['orders', storeId] as const,
    // A page of the list, by its filters and its sort (the cursor is the page param of the query)
    list: (storeId: string, filter: object, sort: string) =>
      ['orders', storeId, 'list', filter, sort] as const,
    // Under the order: whatever changes an order makes its detail stale
    byId: (storeId: string, orderId: string) => ['orders', storeId, orderId] as const,
    // The messages that were asked for about the order (its history), under the order
    messages: (storeId: string, orderId: string) =>
      ['orders', storeId, orderId, 'messages'] as const,
    // The draft of "Copy order": read fresh every time it is opened, and outside `orders.all` so that an event of the
    // orders never rebuilds a draft the agent is editing
    copy: (storeId: string, orderId: string) => ['order-copy', storeId, orderId] as const
  },
  notifications: {
    list: (storeId: string) => ['notifications', storeId] as const,
    // One tab of the center; under `list`, so the event that refreshes `list` refreshes every tab
    filtered: (storeId: string, filter: string) =>
      ['notifications', storeId, 'list', filter] as const,
    unread: (storeId: string) => ['notifications', storeId, 'unread'] as const,
    // The person's own choices for this store; not under `list`, a new notification does not change them
    preferences: (storeId: string) => ['notifications', storeId, 'preferences'] as const
  },

  // Inventory (TDD_16 §3)
  inventory: {
    root: ['inventory'] as const,
    all: (storeId: string) => ['inventory', storeId] as const,
    levels: (storeId: string) => ['inventory', storeId, 'levels'] as const,
    // The levels of the store screen, by the filter and the sort it holds
    levelList: (storeId: string, filter: object) =>
      ['inventory', storeId, 'levels', filter] as const,
    movements: (storeId: string) => ['inventory', storeId, 'movements'] as const,
    // The stock column of the catalog: the products of a page, by their ids
    summary: (storeId: string, productIds: readonly string[]) =>
      ['inventory', storeId, 'summary', [...productIds].sort().join(',')] as const,
    // The levels of one product, one row per item and warehouse
    product: (storeId: string, productId: string) =>
      ['inventory', storeId, 'product', productId] as const,
    // The kardex of one item in one warehouse
    kardex: (storeId: string, productId: string, variantId: string | null, warehouseId: string) =>
      ['inventory', storeId, 'kardex', productId, variantId, warehouseId] as const,
    warehouses: (storeId: string) => ['inventory', storeId, 'warehouses'] as const
  },
  // Keyed by the store the request goes through: the api reads the organization from X-Store-Id and the web
  // never holds the organization id
  warehouses: {
    // Every store's cache: a warehouse belongs to the organization, so a change makes the list of every store stale
    root: ['warehouses'] as const,
    all: (storeId: string) => ['warehouses', storeId] as const,
    list: (storeId: string) => ['warehouses', storeId, 'list'] as const
  },
  // Keyed by the store of the request, like the warehouses: every mutation makes the ROOT stale, so the list and the
  // detail of every store's cache are read again (what a transfer shows is the lines of the caller's stores)
  transfers: {
    root: ['transfers'] as const,
    all: (storeId: string) => ['transfers', storeId] as const,
    list: (storeId: string, status: string, warehouseId: string) =>
      ['transfers', storeId, 'list', status, warehouseId] as const,
    byId: (storeId: string, id: string) => ['transfers', storeId, id] as const,
    // The autocomplete of the draft: the products of one store by text
    picker: (storeId: string, q: string) => ['transfers', storeId, 'picker', q] as const
  },
  // Keyed by the store the request goes through (the api reads the organization from X-Store-Id)
  counts: {
    // Every store's cache: a count belongs to the organization, so a change makes the list of every store stale
    root: ['counts'] as const,
    all: (storeId: string) => ['counts', storeId] as const,
    list: (storeId: string, status: string | null) => ['counts', storeId, 'list', status] as const,
    // The whole sheet of one count: its header, its totals and every line
    detail: (storeId: string, countId: string) => ['counts', storeId, 'detail', countId] as const,
    warehouses: (storeId: string) => ['counts', storeId, 'warehouses'] as const
  },

  // Shipping (TDD_17 §3)
  shipments: {
    all: (storeId: string) => ['shipments', storeId] as const,
    byOrder: (storeId: string, orderId: string) =>
      ['shipments', storeId, 'order', orderId] as const,
    // The shipments of the orders a page draws, for the guide and carrier columns
    forOrders: (storeId: string, orderIds: readonly string[]) =>
      ['shipments', storeId, 'orders', [...orderIds].sort().join(',')] as const,
    bulkJob: (storeId: string, jobId: string) => ['shipments', storeId, 'bulk', jobId] as const,
    // The Shipments screen: the list for its filters, and one guide with its history
    list: (storeId: string, filter: object) => ['shipments', storeId, 'list', filter] as const,
    detail: (storeId: string, shipmentId: string) =>
      ['shipments', storeId, 'detail', shipmentId] as const
  },
  carriers: {
    all: (storeId: string) => ['carriers', storeId] as const,
    // Settings → Carriers: what can be connected, and the connections of the store
    registry: (storeId: string) => ['carriers', storeId, 'registry'] as const,
    list: (storeId: string) => ['carriers', storeId, 'list'] as const,
    statusMappings: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'status-mappings'] as const,
    unmappedStatuses: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'unmapped-statuses'] as const,
    // The places a carrier lists (the api keeps them a day) and the codes its plugin knows
    locations: (storeId: string, connectionId: string, parentId: string | null, search: string) =>
      ['carriers', storeId, connectionId, 'locations', parentId, search] as const,
    statusCatalog: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'status-catalog'] as const,
    // The balance of prepaid guides and the refund benefit of a connection (TDD_17 §4.18)
    guideBalance: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'guide-balance'] as const,
    guideMovements: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'guide-movements'] as const,
    guidePolicy: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'guide-policy'] as const,
    benefit: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'benefit'] as const,
    benefitPeriods: (storeId: string, connectionId: string) =>
      ['carriers', storeId, connectionId, 'benefit-periods'] as const
  },
  pickups: {
    all: (storeId: string) => ['pickups', storeId] as const,
    // The Pickups screen: the list for its filters, and the manifest of one pickup
    list: (storeId: string, filter: object) => ['pickups', storeId, 'list', filter] as const,
    manifest: (storeId: string, pickupId: string) =>
      ['pickups', storeId, 'manifest', pickupId] as const
  },
  returns: {
    all: (storeId: string) => ['returns', storeId] as const,
    list: (storeId: string, filter: object) => ['returns', storeId, 'list', filter] as const,
    detail: (storeId: string, returnId: string) =>
      ['returns', storeId, 'detail', returnId] as const,
    // The returns of one order (the panel of the order detail)
    ofOrder: (storeId: string, orderId: string) =>
      ['returns', storeId, 'of-order', orderId] as const,
    receptionBatches: (storeId: string) => ['returns', storeId, 'reception-batches'] as const,
    receptionBatch: (storeId: string, batchId: string) =>
      ['returns', storeId, 'reception-batches', batchId] as const
  },
  orderTemplates: {
    all: (storeId: string) => ['order-templates', storeId] as const,
    // The writes in flight (save, delete) of the store's templates
    writing: (storeId: string) => ['order-template-write', storeId] as const,
    // Apart from `all`, so that saving a template does not refetch the previews
    preview: (storeId: string, locale: string, body: string) =>
      ['order-template-preview', storeId, locale, body] as const
  },
  // Who pays the return leg by default (Settings → Returns)
  returnSettings: {
    store: (storeId: string) => ['return-settings', storeId] as const
  },
  remittances: {
    all: (storeId: string) => ['remittances', storeId] as const,
    list: (storeId: string, filter: object) => ['remittances', storeId, 'list', filter] as const,
    pending: (storeId: string, connectionId: string | null) =>
      ['remittances', storeId, 'pending', connectionId] as const,
    detail: (storeId: string, remittanceId: string) =>
      ['remittances', storeId, 'detail', remittanceId] as const,
    profiles: (storeId: string, connectionId: string | null) =>
      ['remittances', storeId, 'profiles', connectionId] as const,
    // The preview of the mapper: the sample and the mapping being tried
    preview: (storeId: string, request: object) =>
      ['remittances', storeId, 'preview', request] as const
  },
  returnReception: {
    batch: (storeId: string, batchId: string) => ['return-reception', storeId, batchId] as const
  },
  dsr: {
    all: (storeId: string) => ['dsr-requests', storeId] as const,
    list: (storeId: string) => ['dsr-requests', storeId, 'list'] as const,
    one: (storeId: string, id: string) => ['dsr-requests', storeId, 'one', id] as const
  },
  dsrForm: {
    one: (storeId: string) => ['dsr-form', storeId] as const
  },
  auditLog: {
    all: (storeId: string) => ['audit-log', storeId] as const,
    list: (storeId: string, filter: object) => ['audit-log', storeId, 'list', filter] as const,
    entry: (storeId: string, id: string) => ['audit-log', storeId, 'entry', id] as const
  },
  exports: {
    all: (storeId: string) => ['exports', storeId] as const,
    list: (storeId: string, type: string | null, status: string | null) =>
      ['exports', storeId, type, status] as const
  },
  media: {
    // Every signed link of the store: a file processed (its variants now exist) makes them all stale
    all: (storeId: string) => ['media', storeId] as const,
    // The signed links of one clean file; they expire, so the query has a short life
    urls: (storeId: string, mediaId: string) => ['media', storeId, mediaId, 'urls'] as const
  },
  preferences: {
    store: (storeId: string) => ['preferences', storeId] as const,
    // The `orders` block, which the create-order drawer reads for its checkboxes and the discount limit
    orders: (storeId: string) => ['preferences', storeId, 'orders'] as const
  },
  members: {
    directory: (storeId: string) => ['members', storeId, 'directory'] as const
  },
  channels: {
    directory: (storeId: string) => ['channels', storeId, 'directory'] as const,
    templates: (storeId: string, pluginId: string, connectionId: string) =>
      ['channels', storeId, 'templates', pluginId, connectionId] as const
  },
  // The widgets of the plugins in the inbox sidebar, and the same list Settings draws with the hidden ones
  pluginWidgets: {
    list: (storeId: string) => ['plugin-widgets', storeId, 'list'] as const,
    settings: (storeId: string) => ['plugin-widgets', storeId, 'settings'] as const
  },
  snippets: {
    all: (storeId: string) => ['snippets', storeId] as const
  },
  inboxBehavior: {
    store: (storeId: string) => ['inbox-behavior', storeId] as const
  },
  // The inventory switches of the store (Settings → Inventory)
  inventorySettings: {
    store: (storeId: string) => ['inventory-settings', storeId] as const
  },
  presence: {
    team: (storeId: string) => ['presence', storeId] as const
  },

  // The page of an invitation, read before the person has a session
  invitations: {
    byToken: (token: string) => ['invitations', token] as const
  },
  // The stores of the organization of the store in storeId (the api reads it from X-Store-Id)
  organizations: {
    // Everything read through the store: a create, rename or delete refreshes all of it
    all: (storeId: string) => ['organizations', storeId] as const,
    stores: (storeId: string) => ['organizations', storeId, 'stores'] as const,
    current: (storeId: string) => ['organizations', storeId, 'current'] as const,
    // The one store of the General page; under `stores`, so a create, rename or delete refreshes it
    store: (storeId: string, id: string) => ['organizations', storeId, 'stores', id] as const
  },
  // Suppliers, purchase orders and what is owed (TDD_18 §2.7, Step 4B.9a-4). They sit under the `finance` root on purpose: a purchase writes
  // entries, so `finance.root` makes them stale with the rest of the books
  purchases: {
    suppliers: (storeId: string, filters: Record<string, string>) =>
      ['finance', storeId, 'purchases', 'suppliers', filters] as const,
    allSuppliers: (storeId: string) =>
      ['finance', storeId, 'purchases', 'suppliers', 'all'] as const,
    supplier: (storeId: string, id: string) =>
      ['finance', storeId, 'purchases', 'supplier', id] as const,
    supplierBalance: (storeId: string, id: string) =>
      ['finance', storeId, 'purchases', 'supplier', id, 'balance'] as const,
    supplierPayments: (storeId: string, id: string) =>
      ['finance', storeId, 'purchases', 'supplier', id, 'payments'] as const,
    paymentReturns: (storeId: string, paymentId: string) =>
      ['finance', storeId, 'purchases', 'payment', paymentId, 'returns'] as const,
    payables: (storeId: string, filters: Record<string, string>) =>
      ['finance', storeId, 'purchases', 'payables', filters] as const,
    orders: (storeId: string, filters: Record<string, string>) =>
      ['finance', storeId, 'purchases', 'orders', filters] as const,
    order: (storeId: string, id: string) => ['finance', storeId, 'purchases', 'order', id] as const,
    orderPayments: (storeId: string, id: string) =>
      ['finance', storeId, 'purchases', 'order', id, 'payments'] as const,
    // The purchases from excluded subjects (D20b): one list, newest first
    excludedSubject: (storeId: string) =>
      ['finance', storeId, 'purchases', 'excluded-subject'] as const,
    // The data requests of the sellers of those purchases (Step 7.2): the list, newest first
    dsrSeller: (storeId: string) => ['finance', storeId, 'purchases', 'dsr-seller'] as const,
    // The sellers the nightly index cannot read, and how many rows are still to index (the same screen)
    dsrSellerIndex: (storeId: string) =>
      ['finance', storeId, 'purchases', 'dsr-seller-index'] as const
  },
  // Keyed by the store of the request, like the warehouses: the books belong to the organization, so a mutation makes the ROOT
  // stale and every store's cache reads again (TDD_18 §3)
  finance: {
    root: ['finance'] as const,
    all: (storeId: string) => ['finance', storeId] as const,
    setup: (storeId: string) => ['finance', storeId, 'setup'] as const,
    settings: (storeId: string) => ['finance', storeId, 'settings'] as const,
    accounts: (storeId: string) => ['finance', storeId, 'accounts'] as const,
    accountRoles: (storeId: string) => ['finance', storeId, 'account-roles'] as const,
    paymentAccounts: (storeId: string) => ['finance', storeId, 'payment-accounts'] as const,
    taxRates: (storeId: string) => ['finance', storeId, 'tax-rates'] as const,
    vatReport: (storeId: string, from: string, to: string) =>
      ['finance', storeId, 'reports', 'vat', from, to] as const,
    // The statements and the lists with age (Step 4B.9b-3): one key per report and the range or day it was asked for
    incomeStatement: (storeId: string, from: string, to: string) =>
      ['finance', storeId, 'reports', 'income-statement', from, to] as const,
    balanceSheet: (storeId: string, asOf: string) =>
      ['finance', storeId, 'reports', 'balance-sheet', asOf] as const,
    cashFlow: (storeId: string, from: string, to: string) =>
      ['finance', storeId, 'reports', 'cash-flow', from, to] as const,
    aging: (storeId: string, kind: string, asOf: string) =>
      ['finance', storeId, 'reports', 'aging', kind, asOf] as const,
    // The margin by product and the state of the weekly check of the chain (Step 4B.9b-4a)
    marginReport: (storeId: string, from: string, to: string) =>
      ['finance', storeId, 'reports', 'margin', from, to] as const,
    chainStatus: (storeId: string) => ['finance', storeId, 'reports', 'chain-status'] as const,
    // The legal books: the layouts, a book of a month (a layout change or a close makes it stale with the rest of `finance`), the frozen ones
    bookLayouts: (storeId: string) => ['finance', storeId, 'book-layouts'] as const,
    book: (storeId: string, kind: string, periodId: string) =>
      ['finance', storeId, 'books', kind, periodId] as const,
    frozenBook: (storeId: string, id: string) => ['finance', storeId, 'frozen-book', id] as const,
    frozenBooks: (storeId: string, periodId: string) =>
      ['finance', storeId, 'frozen-books', periodId] as const,
    storeTaxSettings: (storeId: string) => ['finance', storeId, 'store-tax-settings'] as const,
    periods: (storeId: string) => ['finance', storeId, 'periods'] as const,
    entries: (storeId: string, filters: Record<string, string>) =>
      ['finance', storeId, 'entries', filters] as const,
    entry: (storeId: string, id: string) => ['finance', storeId, 'entries', id] as const,
    // A period, or every period when none is named
    balances: (storeId: string, periodId: string | null) =>
      ['finance', storeId, 'balances', periodId] as const,
    postings: (storeId: string) => ['finance', storeId, 'postings'] as const,
    trialBalance: (storeId: string, periodId: string) =>
      ['finance', storeId, 'reports', 'trial-balance', periodId] as const,
    // The ledger of one account in a range (its pages are the pages of one infinite query)
    ledger: (storeId: string, accountId: string, from: string, to: string) =>
      ['finance', storeId, 'reports', 'ledger', accountId, from, to] as const,
    transactions: (storeId: string, filters: Record<string, string>) =>
      ['finance', storeId, 'transactions', filters] as const,
    transaction: (storeId: string, id: string) => ['finance', storeId, 'transactions', id] as const,
    // The signed links of the receipt of a transaction: they expire, so they are asked when the file is opened
    transactionDocument: (storeId: string, id: string) =>
      ['finance', storeId, 'transactions', id, 'document'] as const,
    // The bank reconciliation by CSV (Step 4B.9a-3): every key sits under `bank`, so a decision makes the lines, the status and the
    // difference stale together with one prefix
    bank: {
      all: (storeId: string) => ['finance', storeId, 'bank'] as const,
      profiles: (storeId: string, accountId: string) =>
        ['finance', storeId, 'bank', 'profiles', accountId] as const,
      imports: (storeId: string, accountId: string) =>
        ['finance', storeId, 'bank', 'imports', accountId] as const,
      import: (storeId: string, importId: string) =>
        ['finance', storeId, 'bank', 'import', importId] as const,
      lines: (storeId: string, importId: string, filter: string, after: number | null) =>
        ['finance', storeId, 'bank', 'lines', importId, filter, after] as const,
      difference: (storeId: string, importId: string) =>
        ['finance', storeId, 'bank', 'difference', importId] as const,
      draft: (storeId: string, lineId: string, useDescriptionAsMemo: boolean) =>
        ['finance', storeId, 'bank', 'draft', lineId, useDescriptionAsMemo] as const,
      candidates: (storeId: string, lineId: string) =>
        ['finance', storeId, 'bank', 'candidates', lineId] as const,
      // The mapper's preview of a sample: outside the family a decision makes stale (it reads nothing of the books)
      preview: (storeId: string, request: unknown) =>
        ['finance', storeId, 'bank-preview', request] as const,
      status: (storeId: string, accountId: string, year: number, month: number) =>
        ['finance', storeId, 'bank', 'status', accountId, year, month] as const
    }
  },
  // The person's own account: no store in the key, because it belongs to the person
  account: {
    profile: ['account', 'profile'] as const,
    preferences: ['account', 'preferences'] as const,
    sessions: ['account', 'sessions'] as const
  },

  // The fiscal documents (TDD_18 §8, Step 4B.9b-2): the organization's, asked through the store of the request like the books. A write
  // makes the ROOT stale; the lists carry their filters in the key.
  fiscal: {
    root: ['fiscal'] as const,
    providers: (storeId: string) => ['fiscal', storeId, 'providers'] as const,
    issuer: (storeId: string) => ['fiscal', storeId, 'issuer'] as const,
    series: (storeId: string) => ['fiscal', storeId, 'series'] as const,
    documents: (storeId: string, filters: Record<string, string>) =>
      ['fiscal', storeId, 'documents', filters] as const,
    document: (storeId: string, id: string) => ['fiscal', storeId, 'document', id] as const,
    delivery: (storeId: string, id: string, subject: string) =>
      ['fiscal', storeId, 'delivery', id, subject] as const
  },

  session: ['session'] as const
} as const

// Whether a query key belongs to the bank reconciliation of any store: the shape of the key lives here, next to the keys
export function isFinanceBankKey(key: readonly unknown[]): boolean {
  const family = QueryKeys.finance.bank.all('')
  return key[0] === family[0] && key[2] === family[2]
}
