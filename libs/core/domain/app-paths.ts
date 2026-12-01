// The only place frontend paths are built. Notification.actionPath, search hits and the PWA
// manifest all use these.

export const StoreSettingsSections = {
  GENERAL: 'general',
  CHANNELS: 'channels',
  PLUGINS: 'plugins',
  TEAM: 'team',
  ROUTING: 'routing',
  BUSINESS_HOURS: 'business-hours',
  TAGS: 'tags',
  SNIPPETS: 'snippets',
  INBOX: 'inbox',
  SAFETY: 'safety',
  RETENTION: 'retention',
  AUDIT_LOG: 'audit-log',
  DATA_REQUESTS: 'data-requests',
  WEBHOOKS: 'webhooks',
  API_KEYS: 'api-keys',
  INVENTORY: 'inventory',
  CARRIERS: 'carriers',
  ORDER_TEMPLATES: 'order-templates',
  RETURNS: 'returns',
  PREFERENCES: 'preferences'
} as const

export type StoreSettingsSection =
  (typeof StoreSettingsSections)[keyof typeof StoreSettingsSections]

// The key of the fragment that carries the token of the verification mail of a data request (`#token=...`)
export const DSR_VERIFY_FRAGMENT_KEY = 'token'
// The same key carries the token of the page that hands over the file of an access or portability request
export const DSR_EXPORT_FRAGMENT_KEY = 'token'
// What that token looks like: 256 bits in base64url (43 characters). The api checks it, and the page does not send what cannot be one
export const DSR_VERIFY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

// The key of the fragment that carries the key of the store in the address of the public form of data requests (`#key=...`)
export const DSR_REQUEST_FRAGMENT_KEY = 'key'
// What the api accepts as a store key (`dsrIntakeSchema`): the form does not send what cannot be one
export const DSR_REQUEST_KEY_MIN_LENGTH = 16
export const DSR_REQUEST_KEY_MAX_LENGTH = 128

// The login says why the person is there: a session that ended is `?reason=expired`
export const LOGIN_REASON_PARAM = 'reason'
export const LOGIN_REASON_EXPIRED = 'expired'

export const AppPaths = {
  home: '/', // Has no content: it goes to the store used last, or to the login
  login: '/login',
  loginExpired: `/login?${LOGIN_REASON_PARAM}=${LOGIN_REASON_EXPIRED}`, // The login of a person whose session ended
  magicLink: '/login/verify', // The one page that POSTs the magic-link token
  noAccess: '/no-access', // A user with no membership: after a revocation or a removal
  invitation: (token: string) => `/invitations/${token}`,
  // The page of the one-click unsubscribe of the notification emails: public, the signed token travels in the fragment (`#t=...`), which a
  // browser never sends to a server and never puts in a Referer
  unsubscribe: '/unsubscribe',
  // The page that confirms a public data request (the link of the verification mail): public, the token travels in the fragment
  dsrVerify: '/compliance/dsr/verify',
  // The page that hands a person the file of their access or portability request (the link of the closing mail): public, the token travels in
  // the fragment, like the page that confirms a request
  dsrExport: '/compliance/dsr/export',
  // The public form of data requests: public, the key of the store travels in the fragment (`#key=...`), so no log and no Referer holds it
  dsrRequest: '/compliance/dsr/request',
  store: {
    inbox: (storeId: string) => `/s/${storeId}/inbox`,
    conversation: (storeId: string, conversationId: string) =>
      `/s/${storeId}/inbox/${conversationId}`,
    customers: (storeId: string) => `/s/${storeId}/customers`,
    customer: (storeId: string, customerId: string) => `/s/${storeId}/customers/${customerId}`,
    orders: (storeId: string) => `/s/${storeId}/orders`,
    order: (storeId: string, orderId: string) => `/s/${storeId}/orders/${orderId}`,
    newOrder: (storeId: string) => `/s/${storeId}/orders/new`,
    products: (storeId: string) => `/s/${storeId}/products`,
    inventory: (storeId: string) => `/s/${storeId}/inventory`,
    // The stock screen with only the items at their alert threshold (the link of the low-stock notice)
    inventoryLow: (storeId: string) => `/s/${storeId}/inventory?lowStock=true`,
    shipments: (storeId: string) => `/s/${storeId}/shipments`,
    pickups: (storeId: string) => `/s/${storeId}/pickups`,
    returns: (storeId: string) => `/s/${storeId}/returns`,
    return: (storeId: string, returnId: string) => `/s/${storeId}/returns/${returnId}`,
    returnsReception: (storeId: string) => `/s/${storeId}/returns/receive`,
    remittances: (storeId: string) => `/s/${storeId}/remittances`,
    remittance: (storeId: string, remittanceId: string) =>
      `/s/${storeId}/remittances/${remittanceId}`,
    remittanceImport: (storeId: string) => `/s/${storeId}/remittances/import`,
    analytics: (storeId: string) => `/s/${storeId}/analytics`,
    analyticsReports: (storeId: string) => `/s/${storeId}/analytics/reports`,
    settings: (storeId: string, section: StoreSettingsSection = StoreSettingsSections.GENERAL) =>
      `/s/${storeId}/settings/${section}`,
    exports: (storeId: string) => `/s/${storeId}/exports`,
    // The results of a search (Step 5.1). The text and the kind of thing travel in the address, so a result
    // page can be shared, bookmarked and reached with Back
    search: (storeId: string, text?: string) =>
      text === undefined || text === ''
        ? `/s/${storeId}/search`
        : `/s/${storeId}/search?q=${encodeURIComponent(text)}`
  },
  org: {
    profile: '/org/profile',
    stores: '/org/stores',
    warehouses: '/org/warehouses',
    transfers: '/org/transfers',
    transfer: (id: string) => `/org/transfers/${id}`,
    counts: '/org/counts',
    count: (countId: string) => `/org/counts/${countId}`,
    auditLog: '/org/audit-log',
    compliance: '/org/compliance'
  },
  // The books of the organization (TDD_18 §12): one area of their own, shown by the permissions `finance:*` and never by a store setting
  finance: {
    home: '/finance',
    accounts: '/finance/accounts',
    journal: '/finance/journal',
    transactions: '/finance/transactions',
    taxes: '/finance/taxes',
    settings: '/finance/settings',
    periods: '/finance/periods',
    reports: '/finance/reports',
    suppliers: '/finance/suppliers',
    purchases: '/finance/purchases',
    purchase: (id: string): string => `/finance/purchases/${id}`,
    excludedSubjectPurchases: '/finance/purchases/excluded-subject',
    dsrSeller: '/finance/dsr-seller',
    payables: '/finance/payables',
    reconciliation: '/finance/reconciliation',
    fiscal: '/finance/fiscal',
    fiscalIssuer: '/finance/fiscal/issuer',
    fiscalAnnexes: '/finance/fiscal/annexes',
    statements: '/finance/statements',
    aging: '/finance/aging',
    vat: '/finance/vat',
    margin: '/finance/margin',
    books: '/finance/books'
  },
  account: {
    profile: '/account/profile',
    preferences: '/account/preferences',
    notifications: '/account/notifications',
    security: '/account/security'
  }
} as const
