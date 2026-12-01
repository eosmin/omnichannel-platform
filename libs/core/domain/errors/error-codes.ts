// Format: DOMAIN_ENTITY_REASON. The backend returns codes; the frontend translates them via i18n.
export const ErrorCodes = {
  // Auth
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  AUTH_TOKEN_INVALID: 'AUTH_TOKEN_INVALID',
  AUTH_REFRESH_TOKEN_REUSED: 'AUTH_REFRESH_TOKEN_REUSED',
  AUTH_UNAUTHORIZED: 'AUTH_UNAUTHORIZED',
  AUTH_EMAIL_ALREADY_EXISTS: 'AUTH_EMAIL_ALREADY_EXISTS',

  // Tenancy
  TENANT_NOT_FOUND: 'TENANT_NOT_FOUND',
  TENANT_HEADER_MISSING: 'TENANT_HEADER_MISSING',
  TENANT_ACCESS_DENIED: 'TENANT_ACCESS_DENIED',
  TENANT_MEMBER_ALREADY_EXISTS: 'TENANT_MEMBER_ALREADY_EXISTS',
  TENANT_MEMBER_SUSPENDED: 'TENANT_MEMBER_SUSPENDED',
  TENANT_INVITEE_SUSPENDED: 'TENANT_INVITEE_SUSPENDED',
  TENANT_INVITATION_INVALID: 'TENANT_INVITATION_INVALID',
  TENANT_INVITATION_EXPIRED: 'TENANT_INVITATION_EXPIRED',
  TENANT_INVITATION_EMAIL_MISMATCH: 'TENANT_INVITATION_EMAIL_MISMATCH',
  TENANT_CANNOT_REMOVE_LAST_ADMIN: 'TENANT_CANNOT_REMOVE_LAST_ADMIN',

  // Permissions
  PERMISSION_DENIED: 'PERMISSION_DENIED',

  // Resources
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  RESOURCE_ALREADY_EXISTS: 'RESOURCE_ALREADY_EXISTS',
  RESOURCE_CONFLICT: 'RESOURCE_CONFLICT',

  // Validation
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  // A search text that matches more rows than the answer can carry: the caller must refine it (400)
  SEARCH_TOO_BROAD: 'SEARCH_TOO_BROAD',
  VALIDATION_INVALID_INPUT: 'VALIDATION_INVALID_INPUT',
  VALIDATION_URL_NOT_ALLOWED: 'VALIDATION_URL_NOT_ALLOWED',
  // The body of a request is bigger than the parser accepts (413)
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',

  // Rate limiting
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',

  // Channels
  CHANNEL_NOT_CONNECTED: 'CHANNEL_NOT_CONNECTED',
  CHANNEL_CONNECTION_NOT_FOUND: 'CHANNEL_CONNECTION_NOT_FOUND',
  CHANNEL_MESSAGE_FAILED: 'CHANNEL_MESSAGE_FAILED',
  // A reply that failed may still have reached the customer: it cannot be thrown away, only sent again
  MESSAGE_DISCARD_OUTCOME_UNKNOWN: 'MESSAGE_DISCARD_OUTCOME_UNKNOWN',
  CHANNEL_WINDOW_EXPIRED: 'CHANNEL_WINDOW_EXPIRED',
  CHANNEL_TEMPLATE_NOT_APPROVED: 'CHANNEL_TEMPLATE_NOT_APPROVED',
  CHANNEL_CREDENTIALS_INVALID: 'CHANNEL_CREDENTIALS_INVALID',
  // The provider refused one feature for a permission the token or the app lacks, while the rest (a text) works:
  // it is not a bad token and nothing about the connection changes
  CHANNEL_FEATURE_NOT_PERMITTED: 'CHANNEL_FEATURE_NOT_PERMITTED',
  CHANNEL_ACCOUNT_IN_USE: 'CHANNEL_ACCOUNT_IN_USE', // The account is active in another store
  CHANNEL_WEBHOOK_SIGNATURE_INVALID: 'CHANNEL_WEBHOOK_SIGNATURE_INVALID',
  CHANNEL_CAPABILITY_UNSUPPORTED: 'CHANNEL_CAPABILITY_UNSUPPORTED',
  CHANNEL_FILE_TYPE_UNSUPPORTED: 'CHANNEL_FILE_TYPE_UNSUPPORTED', // The channel takes no file of that type
  CHANNEL_FILE_TOO_LARGE: 'CHANNEL_FILE_TOO_LARGE', // The file is larger than the channel takes
  CHANNEL_TOO_MANY_FILES: 'CHANNEL_TOO_MANY_FILES', // More files in one message than the channel takes
  CHANNEL_PROFILE_UNAVAILABLE: 'CHANNEL_PROFILE_UNAVAILABLE',
  WIDGET_ORIGIN_NOT_ALLOWED: 'WIDGET_ORIGIN_NOT_ALLOWED',
  WIDGET_TOKEN_INVALID: 'WIDGET_TOKEN_INVALID',

  // Plugins
  PLUGIN_NOT_FOUND: 'PLUGIN_NOT_FOUND',
  PLUGIN_ALREADY_REGISTERED: 'PLUGIN_ALREADY_REGISTERED',
  PLUGIN_LIMIT_REACHED: 'PLUGIN_LIMIT_REACHED',
  PLUGIN_ICON_INVALID: 'PLUGIN_ICON_INVALID',
  PLUGIN_ALREADY_INSTALLED: 'PLUGIN_ALREADY_INSTALLED',
  PLUGIN_NOT_INSTALLED: 'PLUGIN_NOT_INSTALLED',
  PLUGIN_INSTALLATION_FAILED: 'PLUGIN_INSTALLATION_FAILED',
  PLUGIN_CONTRACT_VIOLATION: 'PLUGIN_CONTRACT_VIOLATION',
  PLUGIN_SCOPE_DENIED: 'PLUGIN_SCOPE_DENIED',
  PLUGIN_API_KEY_INVALID: 'PLUGIN_API_KEY_INVALID',
  // The webhook endpoint did not answer the install challenge as it must (not public, unreachable, or another answer)
  PLUGIN_CHALLENGE_FAILED: 'PLUGIN_CHALLENGE_FAILED',
  // The scopes the owner authorized are not the ones the manifest asks for now (it changed after the consent screen)
  PLUGIN_CONSENT_MISMATCH: 'PLUGIN_CONSENT_MISMATCH',
  // The setup code is unknown, expired or already used (one answer for the three)
  PLUGIN_SETUP_CODE_INVALID: 'PLUGIN_SETUP_CODE_INVALID',
  // Revoking an integration plugin takes the word typed as written (TDD_10 §6.6)
  PLUGIN_REVOKE_NOT_CONFIRMED: 'PLUGIN_REVOKE_NOT_CONFIRMED',
  // Deleting a plugin takes its name typed as written
  PLUGIN_DELETE_NOT_CONFIRMED: 'PLUGIN_DELETE_NOT_CONFIRMED',
  // A plugin that is installed, waiting for its setup, closing its webhooks or holding connections is not deleted
  PLUGIN_IN_USE: 'PLUGIN_IN_USE',
  // The session of a plugin widget is unknown, expired, another person's, or its installation was revoked (one answer for all)
  PLUGIN_WIDGET_SESSION_INVALID: 'PLUGIN_WIDGET_SESSION_INVALID',
  // The key of a store that calls the public API is missing, unknown, revoked or expired (one answer for all four)
  API_KEY_INVALID: 'API_KEY_INVALID',

  // Business logic
  ORDER_CANNOT_BE_CANCELLED: 'ORDER_CANNOT_BE_CANCELLED',
  ORDER_INVALID_STATUS_TRANSITION: 'ORDER_INVALID_STATUS_TRANSITION',
  ORDER_FIELD_NOT_EDITABLE: 'ORDER_FIELD_NOT_EDITABLE',
  // The sums of the order do not fit the 32 bits of the column, or the discount is more than the subtotal
  ORDER_TOTAL_OUT_OF_RANGE: 'ORDER_TOTAL_OUT_OF_RANGE',
  ORDER_DISCOUNT_EXCEEDS_SUBTOTAL: 'ORDER_DISCOUNT_EXCEEDS_SUBTOTAL',
  // A payment status the payment cannot move to, or a payment the order cannot take (manual payments, v1.2)
  ORDER_PAYMENT_INVALID_STATUS_TRANSITION: 'ORDER_PAYMENT_INVALID_STATUS_TRANSITION',
  ORDER_PAYMENT_NOT_ALLOWED: 'ORDER_PAYMENT_NOT_ALLOWED',
  CONVERSATION_ALREADY_RESOLVED: 'CONVERSATION_ALREADY_RESOLVED',
  CONVERSATION_INVALID_STATUS_TRANSITION: 'CONVERSATION_INVALID_STATUS_TRANSITION',
  // The customer was erased (Step 7.2): nothing is written for them or sent to them any more (409; a message that was queued fails with it)
  CUSTOMER_ERASED: 'CUSTOMER_ERASED',
  CUSTOMER_MERGE_SAME_ID: 'CUSTOMER_MERGE_SAME_ID',
  CUSTOMER_UNMERGE_WINDOW_EXPIRED: 'CUSTOMER_UNMERGE_WINDOW_EXPIRED',
  // A rule, not a race: conversations point to the identity, so it stays (409)
  CUSTOMER_IDENTITY_HAS_CONVERSATIONS: 'CUSTOMER_IDENTITY_HAS_CONVERSATIONS',
  // A store with rows in its tables, and the last store of an organization, are not deleted (409)
  ORG_STORE_HAS_DATA: 'ORG_STORE_HAS_DATA',
  ORG_STORE_IS_LAST: 'ORG_STORE_IS_LAST',
  // The books are in one currency (TDD_18 §2.8): a store of an organization that keeps books does not take another (409)
  ORG_STORE_CURRENCY_NOT_BASE: 'ORG_STORE_CURRENCY_NOT_BASE',

  // Inventory (TDD_16 §3)
  INSUFFICIENT_INVENTORY: 'INSUFFICIENT_INVENTORY',
  INVENTORY_WAREHOUSE_NOT_LINKED: 'INVENTORY_WAREHOUSE_NOT_LINKED',
  INVENTORY_WAREHOUSE_HAS_STOCK: 'INVENTORY_WAREHOUSE_HAS_STOCK',
  INVENTORY_TRANSFER_SAME_WAREHOUSE: 'INVENTORY_TRANSFER_SAME_WAREHOUSE',
  INVENTORY_TRANSFER_INVALID_STATUS_TRANSITION: 'INVENTORY_TRANSFER_INVALID_STATUS_TRANSITION',
  INVENTORY_COUNT_INVALID_STATUS_TRANSITION: 'INVENTORY_COUNT_INVALID_STATUS_TRANSITION',
  // Applying a count changes the stock of stores the caller may not apply counts in
  INVENTORY_COUNT_STORES_NOT_ALLOWED: 'INVENTORY_COUNT_STORES_NOT_ALLOWED',
  // Applying a count: the stock engine refused some lines for a reason that is not the stock (`metadata.lines`)
  INVENTORY_COUNT_LINES_REFUSED: 'INVENTORY_COUNT_LINES_REFUSED',
  INVENTORY_ADJUSTMENT_REASON_REQUIRED: 'INVENTORY_ADJUSTMENT_REASON_REQUIRED',
  // The product has trackInventory off: it has no stock to move (TDD_16 §2)
  INVENTORY_PRODUCT_NOT_TRACKED: 'INVENTORY_PRODUCT_NOT_TRACKED',
  // The product has variants: stock is added to a variant, never to the bare product
  INVENTORY_VARIANT_REQUIRED: 'INVENTORY_VARIANT_REQUIRED',
  // The warehouse is switched off: it takes no new stock and no reservation
  INVENTORY_WAREHOUSE_INACTIVE: 'INVENTORY_WAREHOUSE_INACTIVE',
  // A release or an issue for more units than are reserved there
  INVENTORY_RESERVATION_EXCEEDED: 'INVENTORY_RESERVATION_EXCEEDED',
  // Transfers (TDD_16 §4.5): more units received than were sent; a transfer with no line cannot leave; the caller does
  // not belong to every store whose lines a close would have to settle
  INVENTORY_TRANSFER_RECEIVE_EXCEEDS_DISPATCHED: 'INVENTORY_TRANSFER_RECEIVE_EXCEEDS_DISPATCHED',
  INVENTORY_TRANSFER_EMPTY: 'INVENTORY_TRANSFER_EMPTY',
  INVENTORY_TRANSFER_LINES_OUT_OF_REACH: 'INVENTORY_TRANSFER_LINES_OUT_OF_REACH',
  INVENTORY_TRANSFER_SHORTAGE_ACTION_INVALID: 'INVENTORY_TRANSFER_SHORTAGE_ACTION_INVALID',

  // Shipping (TDD_17 §3)
  SHIPPING_ORDER_NOT_CONFIRMED: 'SHIPPING_ORDER_NOT_CONFIRMED',
  SHIPPING_ACTIVE_SHIPMENT_EXISTS: 'SHIPPING_ACTIVE_SHIPMENT_EXISTS',
  // A guide of the order is still being voided (or its void failed): a guide of another warehouse waits until it is cancelled, by retrying its cancellation or marking it voided by hand
  SHIPPING_ORIGIN_VOID_PENDING: 'SHIPPING_ORIGIN_VOID_PENDING',
  SHIPPING_CARRIER_NOT_ACTIVE: 'SHIPPING_CARRIER_NOT_ACTIVE',
  // The one answer of the public carrier webhook to anything it will not take (an unreadable address, a connection that does
  // not exist or was let go, a bad signature): it says nothing about which
  CARRIER_WEBHOOK_SIGNATURE_INVALID: 'CARRIER_WEBHOOK_SIGNATURE_INVALID',
  SHIPPING_CARRIER_CAPABILITY_MISSING: 'SHIPPING_CARRIER_CAPABILITY_MISSING',
  SHIPPING_LOCATION_REQUIRED: 'SHIPPING_LOCATION_REQUIRED',
  SHIPPING_CARRIER_REJECTED: 'SHIPPING_CARRIER_REJECTED',
  // The carrier did not accept the credentials of a connection (connect, test or edit); the reason, when there is one,
  // is a name of a closed list in the metadata, never the carrier's words
  SHIPPING_CARRIER_CREDENTIALS_INVALID: 'SHIPPING_CARRIER_CREDENTIALS_INVALID',
  SHIPPING_CARRIER_UNAVAILABLE: 'SHIPPING_CARRIER_UNAVAILABLE',
  SHIPPING_OUTCOME_UNKNOWN: 'SHIPPING_OUTCOME_UNKNOWN',
  SHIPPING_INVALID_STATUS_TRANSITION: 'SHIPPING_INVALID_STATUS_TRANSITION',
  SHIPPING_CANNOT_CANCEL_AFTER_PICKUP: 'SHIPPING_CANNOT_CANCEL_AFTER_PICKUP',
  SHIPPING_FEE_OUT_OF_RANGE: 'SHIPPING_FEE_OUT_OF_RANGE',
  SHIPPING_ORIGIN_MISSING: 'SHIPPING_ORIGIN_MISSING',
  // The lines of the order leave from more than one warehouse and the request did not say which one makes the guide
  SHIPPING_ORIGIN_AMBIGUOUS: 'SHIPPING_ORIGIN_AMBIGUOUS',
  // The guide engine (TDD_17 §4.5, §4.6): what an order lacks to be shipped, and what a shipment cannot do
  SHIPPING_RECIPIENT_PHONE_MISSING: 'SHIPPING_RECIPIENT_PHONE_MISSING',
  SHIPPING_ADDRESS_MISSING: 'SHIPPING_ADDRESS_MISSING',
  SHIPPING_CARRIER_REQUIRED: 'SHIPPING_CARRIER_REQUIRED',
  SHIPPING_SERVICE_INVALID: 'SHIPPING_SERVICE_INVALID',
  SHIPPING_LABEL_UNDRAWABLE: 'SHIPPING_LABEL_UNDRAWABLE',
  SHIPPING_LABEL_NOT_AVAILABLE: 'SHIPPING_LABEL_NOT_AVAILABLE',
  SHIPPING_CHECK_NOT_SUPPORTED: 'SHIPPING_CHECK_NOT_SUPPORTED',
  SHIPPING_GUIDE_NUMBER_TAKEN: 'SHIPPING_GUIDE_NUMBER_TAKEN',
  // The numbering prefix of a courier that numbers its own guides is in use by another courier of the store, or printed on its guides
  SHIPPING_GUIDE_PREFIX_TAKEN: 'SHIPPING_GUIDE_PREFIX_TAKEN',
  PICKUP_CUTOFF_PASSED: 'PICKUP_CUTOFF_PASSED',
  // The pickup rules of the connection say no pickups (TDD_17 §4.10), or the carrier makes its pickup with its guides
  PICKUP_NOT_ENABLED: 'PICKUP_NOT_ENABLED',
  PICKUP_SHIPMENT_NOT_ELIGIBLE: 'PICKUP_SHIPMENT_NOT_ELIGIBLE',
  PICKUP_NOTHING_TO_COLLECT: 'PICKUP_NOTHING_TO_COLLECT',
  // The pickup is in a status that does not allow what was asked
  PICKUP_NOT_EDITABLE: 'PICKUP_NOT_EDITABLE',
  ORDER_ALREADY_CONFIRMED: 'ORDER_ALREADY_CONFIRMED',
  ORDER_MESSAGE_VARIABLE_UNKNOWN: 'ORDER_MESSAGE_VARIABLE_UNKNOWN',
  // The channel template that an order message template links to is not listed by the accounts of the store, or none approved it
  ORDER_TEMPLATE_CHANNEL_TEMPLATE_MISSING: 'ORDER_TEMPLATE_CHANNEL_TEMPLATE_MISSING',
  ORDER_TEMPLATE_CHANNEL_TEMPLATE_NOT_APPROVED: 'ORDER_TEMPLATE_CHANNEL_TEMPLATE_NOT_APPROVED',
  ORDER_STATUS_DRIVEN_BY_SHIPMENT: 'ORDER_STATUS_DRIVEN_BY_SHIPMENT',
  ORDER_PRICE_OVERRIDE_FORBIDDEN: 'ORDER_PRICE_OVERRIDE_FORBIDDEN',
  ORDER_PRICE_REASON_REQUIRED: 'ORDER_PRICE_REASON_REQUIRED',
  ORDER_PRICE_APPROVAL_PENDING: 'ORDER_PRICE_APPROVAL_PENDING',
  ORDER_PRICE_SELF_APPROVAL: 'ORDER_PRICE_SELF_APPROVAL',
  // An approval or a rejection of a price change that is not waiting for one
  ORDER_PRICE_APPROVAL_NOT_PENDING: 'ORDER_PRICE_APPROVAL_NOT_PENDING',
  // An order is set to RETURNED by hand while a return of it holds units: the return flow puts it there when the goods are back
  ORDER_HAS_ACTIVE_RETURNS: 'ORDER_HAS_ACTIVE_RETURNS',
  RETURN_INVALID_STATUS_TRANSITION: 'RETURN_INVALID_STATUS_TRANSITION',
  RETURN_QUANTITY_EXCEEDS_DELIVERED: 'RETURN_QUANTITY_EXCEEDS_DELIVERED',
  RETURN_ORDER_NOT_DELIVERED: 'RETURN_ORDER_NOT_DELIVERED',
  // A receipt that does not name every line of the return, or names a warehouse that cannot take the units
  RETURN_RECEIPT_INVALID: 'RETURN_RECEIPT_INVALID',
  // A refund above what the customer paid for the order
  RETURN_REFUND_EXCEEDS_PAID: 'RETURN_REFUND_EXCEEDS_PAID',
  // Voiding a purchase of prepaid guides whose guides were already used: the balance would go below zero
  CARRIER_GUIDE_VOID_EXCEEDS_BALANCE: 'CARRIER_GUIDE_VOID_EXCEEDS_BALANCE',
  REMITTANCE_IMPORT_INVALID: 'REMITTANCE_IMPORT_INVALID',
  REMITTANCE_ALREADY_CONFIRMED: 'REMITTANCE_ALREADY_CONFIRMED',
  REMITTANCE_INVALID_STATUS_TRANSITION: 'REMITTANCE_INVALID_STATUS_TRANSITION',
  // A remittance with no line that settles a shipment: confirming it would change nothing
  REMITTANCE_NOTHING_TO_SETTLE: 'REMITTANCE_NOTHING_TO_SETTLE',
  SURPLUS_HOLD_ALREADY_DECIDED: 'SURPLUS_HOLD_ALREADY_DECIDED',
  SURPLUS_HOLD_REMITTANCE_VOIDED: 'SURPLUS_HOLD_REMITTANCE_VOIDED',
  REMITTANCE_HAS_APPROVED_SURPLUS: 'REMITTANCE_HAS_APPROVED_SURPLUS',
  // A draft cannot hold more lines than one settlement file does
  REMITTANCE_TOO_MANY_LINES: 'REMITTANCE_TOO_MANY_LINES',
  RECEPTION_SHIPMENT_NOT_FOUND: 'RECEPTION_SHIPMENT_NOT_FOUND',
  // The same shipment was scanned twice in one batch
  RECEPTION_DUPLICATE_SCAN: 'RECEPTION_DUPLICATE_SCAN',
  // A shipment no package comes back from (not sent yet, cancelled, already delivered, or the guide of a return leg, which is received through its return)
  RECEPTION_SHIPMENT_NOT_ELIGIBLE: 'RECEPTION_SHIPMENT_NOT_ELIGIBLE',
  // A batch that was completed takes no more packages and no more changes
  RECEPTION_BATCH_CLOSED: 'RECEPTION_BATCH_CLOSED',
  // Another run is completing the batch
  RECEPTION_BATCH_PROCESSING: 'RECEPTION_BATCH_PROCESSING',
  // The package was received and its customer could not be flagged (the batch is retried for that)
  RECEPTION_FLAG_FAILED: 'RECEPTION_FLAG_FAILED',
  // The batch has no package to process
  RECEPTION_BATCH_EMPTY: 'RECEPTION_BATCH_EMPTY',
  // A batch holds ReceptionLimits.MAX_ITEMS packages
  RECEPTION_BATCH_FULL: 'RECEPTION_BATCH_FULL',
  // A package flagged for its customer has neither a reason for the flag nor a note to take it from
  RECEPTION_FLAG_NEEDS_REASON: 'RECEPTION_FLAG_NEEDS_REASON',
  RECEPTION_ALREADY_RECEIVED: 'RECEPTION_ALREADY_RECEIVED',

  // Files
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_TYPE_NOT_ALLOWED: 'FILE_TYPE_NOT_ALLOWED',
  FILE_INFECTED: 'FILE_INFECTED',
  FILE_NOT_READY: 'FILE_NOT_READY',
  // A person asked for more avatar upload urls in the hour than the limit allows (429, with the seconds to wait)
  AVATAR_UPLOAD_LIMIT_EXCEEDED: 'AVATAR_UPLOAD_LIMIT_EXCEEDED',
  // The scan gave up: the file will never be served, the member uploads it again
  FILE_UNSCANNABLE: 'FILE_UNSCANNABLE',
  // The file of a message was missing, infected or not alone when the channel was to receive it
  FILE_UNAVAILABLE: 'FILE_UNAVAILABLE',
  FILE_UPLOAD_FAILED: 'FILE_UPLOAD_FAILED',
  FILE_KEY_OUT_OF_SCOPE: 'FILE_KEY_OUT_OF_SCOPE',
  EXPORT_NOT_READY: 'EXPORT_NOT_READY',
  EXPORT_EXPIRED: 'EXPORT_EXPIRED',
  EXPORT_FAILED: 'EXPORT_FAILED',
  EXPORT_EMPTY: 'EXPORT_EMPTY',
  REPORT_LIMIT_REACHED: 'REPORT_LIMIT_REACHED',
  EXPORT_TOO_LARGE: 'EXPORT_TOO_LARGE',
  // The organization already reads as many finance reports as it may at once (FinanceReportLimits)
  FINANCE_REPORT_BUSY: 'FINANCE_REPORT_BUSY',

  // Finance (TDD_18 §3)
  FINANCE_PERIOD_CLOSED: 'FINANCE_PERIOD_CLOSED',
  FINANCE_ENTRY_UNBALANCED: 'FINANCE_ENTRY_UNBALANCED',
  FINANCE_ACCOUNT_NOT_POSTABLE: 'FINANCE_ACCOUNT_NOT_POSTABLE',
  FINANCE_ACCOUNT_INACTIVE: 'FINANCE_ACCOUNT_INACTIVE',
  FINANCE_ACCOUNT_TYPE_MISMATCH: 'FINANCE_ACCOUNT_TYPE_MISMATCH',
  FINANCE_ACCOUNT_TYPE_LOCKED: 'FINANCE_ACCOUNT_TYPE_LOCKED',
  FINANCE_ACCOUNT_HAS_ENTRIES: 'FINANCE_ACCOUNT_HAS_ENTRIES',
  FINANCE_ROLE_NOT_MAPPED: 'FINANCE_ROLE_NOT_MAPPED',
  FINANCE_BEFORE_START_DATE: 'FINANCE_BEFORE_START_DATE',
  FINANCE_ENTRY_ALREADY_REVERSED: 'FINANCE_ENTRY_ALREADY_REVERSED',
  FINANCE_REOPEN_NOT_LATEST: 'FINANCE_REOPEN_NOT_LATEST',
  FINANCE_OPENING_BALANCE_EXISTS: 'FINANCE_OPENING_BALANCE_EXISTS',
  FINANCE_POSTING_NOT_DISMISSIBLE: 'FINANCE_POSTING_NOT_DISMISSIBLE',
  FINANCE_CLOSE_PENDING_POSTINGS: 'FINANCE_CLOSE_PENDING_POSTINGS',
  FINANCE_CLOSE_PREVIOUS_OPEN: 'FINANCE_CLOSE_PREVIOUS_OPEN',
  // The weekly check found the journal altered and nobody has restored it: no month closes over a chain that does not verify (TDD_18 §11)
  FINANCE_CLOSE_CHAIN_BROKEN: 'FINANCE_CLOSE_CHAIN_BROKEN',
  // The period has not ended yet: a month is not closed before its last day (TDD_18 §5.1)
  FINANCE_CLOSE_NOT_ENDED: 'FINANCE_CLOSE_NOT_ENDED',
  // The trial balance of the period does not balance: an incident, never closed over (TDD_18 §5.1, §11)
  FINANCE_BALANCE_MISMATCHES: 'FINANCE_BALANCE_MISMATCHES',
  // Reopening a period that is open, or closing one that is closed already
  FINANCE_PERIOD_NOT_CLOSED: 'FINANCE_PERIOD_NOT_CLOSED',
  FINANCE_PERIOD_ALREADY_CLOSED: 'FINANCE_PERIOD_ALREADY_CLOSED',
  // Deleting a period (FIN-052): only one that has not started and that nothing points at
  FINANCE_PERIOD_NOT_FUTURE: 'FINANCE_PERIOD_NOT_FUTURE',
  FINANCE_PERIOD_HAS_ACTIVITY: 'FINANCE_PERIOD_HAS_ACTIVITY',
  FINANCE_CURRENCY_UNSUPPORTED: 'FINANCE_CURRENCY_UNSUPPORTED',
  FINANCE_SETUP_REQUIRED: 'FINANCE_SETUP_REQUIRED',
  // A taxed product has no tax rate of its own and the organization has no default one: an order never guesses a rate (TDD_18 §7)
  FINANCE_TAX_RATE_NOT_CONFIGURED: 'FINANCE_TAX_RATE_NOT_CONFIGURED',
  // Switching whether the prices of a store include the tax moves the total of the same catalog: the server asks for the explicit
  // confirmation of the person that changes it (HC-209)
  FINANCE_PRICE_MODE_CHANGE_UNCONFIRMED: 'FINANCE_PRICE_MODE_CHANGE_UNCONFIRMED',
  // Purchases (TDD_18 §3, §2.7): a purchase order moves along its table only, a receipt never takes more than was ordered, and a
  // supplier with bills or payments keeps its payable account
  PURCHASE_ORDER_INVALID_STATUS_TRANSITION: 'PURCHASE_ORDER_INVALID_STATUS_TRANSITION',
  PURCHASE_RECEIPT_EXCEEDS_ORDER: 'PURCHASE_RECEIPT_EXCEEDS_ORDER',
  SUPPLIER_HAS_HISTORY: 'SUPPLIER_HAS_HISTORY',
  // The tax id of a supplier does not have the shape of the country of the books (FIN-212)
  SUPPLIER_TAX_ID_INVALID: 'SUPPLIER_TAX_ID_INVALID',
  // An entry that a bank statement was reconciled with is not reversed (or its transaction voided) until the match is taken back
  FINANCE_ENTRY_RECONCILED: 'FINANCE_ENTRY_RECONCILED',
  // Fiscal documents (TDD_18 §8): an accepted document never changes; a state the document cannot move from; the
  // provider of the issuer is not one this deployment has; the issuer fails the checks of its provider
  FISCAL_DOCUMENT_IMMUTABLE: 'FISCAL_DOCUMENT_IMMUTABLE',
  FISCAL_DOCUMENT_INVALID_TRANSITION: 'FISCAL_DOCUMENT_INVALID_TRANSITION',
  FISCAL_PROVIDER_UNAVAILABLE: 'FISCAL_PROVIDER_UNAVAILABLE',
  FISCAL_ISSUER_INVALID: 'FISCAL_ISSUER_INVALID',
  // A contingency of the issuer that cannot be opened or ended as asked (`details.reason` says why; Step 4B.7c-7)
  FISCAL_CONTINGENCY_INVALID: 'FISCAL_CONTINGENCY_INVALID',
  // The fiscal data of a customer does not pass the checks of the issuer's provider (the fields and codes travel in the metadata, never the values)
  FISCAL_CUSTOMER_DATA_INVALID: 'FISCAL_CUSTOMER_DATA_INVALID',
  // A bank statement file that cannot be read, or whose body is not what an import takes (the rows that failed travel in the metadata)
  BANK_STATEMENT_INVALID: 'BANK_STATEMENT_INVALID',

  // Compliance
  DSR_VERIFICATION_INVALID: 'DSR_VERIFICATION_INVALID',
  // The link to the file of an access or portability request is unknown, used, expired, or its file is gone (one answer for all)
  DSR_EXPORT_LINK_INVALID: 'DSR_EXPORT_LINK_INVALID',
  DSR_ALREADY_COMPLETED: 'DSR_ALREADY_COMPLETED',
  // The customer behind a request no longer matches it (the address changed or the customer was erased): it goes back to review
  DSR_SUBJECT_CHANGED: 'DSR_SUBJECT_CHANGED',
  // Open orders, shipments, returns, remittances or balances stop an erasure (the counts travel in the metadata)
  DSR_BLOCKED_BY_OPEN_WORK: 'DSR_BLOCKED_BY_OPEN_WORK',
  // Nothing carries out an approved erasure yet (Step 7.2-H2b): approving one would promise what no one will do
  DSR_EXECUTOR_UNAVAILABLE: 'DSR_EXECUTOR_UNAVAILABLE',
  // The request is not in a state that takes this decision
  DSR_NOT_REVIEWABLE: 'DSR_NOT_REVIEWABLE',
  // The blind index of the sellers is not complete (rows still to index, or unreadable and not settled): a request for a seller's data is refused,
  // because a partial index would say "nothing found" about a person who may be there (DSR-seller PR 2a)
  SELLER_INDEX_INCOMPLETE: 'SELLER_INDEX_INCOMPLETE',
  // No purchase of that seller in this organization (only for a caller that holds the permissions of the route)
  DSR_SELLER_NOT_FOUND: 'DSR_SELLER_NOT_FOUND',
  // An open request for that seller already exists
  DSR_SELLER_REQUEST_OPEN: 'DSR_SELLER_REQUEST_OPEN',
  // A seller's request that is closed to hand the data over has no file yet (the export of the worker has not ended): closing waits for it, or
  // the closing says in its reason that nothing is handed over (DSR-seller PR 2b)
  DSR_SELLER_EXPORT_REQUIRED: 'DSR_SELLER_EXPORT_REQUIRED',
  // The person who opened a seller's request tries to approve or close it: two different people take part (DSR-seller, WEB-01)
  DSR_SELLER_SAME_PERSON: 'DSR_SELLER_SAME_PERSON',
  // The file of a seller's request is asked for before it exists, after it expired, or on a request that is not approved
  DSR_SELLER_EXPORT_NOT_READY: 'DSR_SELLER_EXPORT_NOT_READY',

  // External
  EXTERNAL_SERVICE_ERROR: 'EXTERNAL_SERVICE_ERROR',
  EXTERNAL_SERVICE_TIMEOUT: 'EXTERNAL_SERVICE_TIMEOUT',

  // The database kept a request waiting for a lock longer than the api allows (ApiLockTimeout): try again
  DATABASE_BUSY: 'DATABASE_BUSY',

  // Redis, which a request needs, could not be reached or did not answer in time: try again (503, never a 500)
  DEPENDENCY_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',

  // The browser could not reach the api: raised by the api client when no answer came, never by the api
  NETWORK_UNAVAILABLE: 'NETWORK_UNAVAILABLE',

  // Generic
  INTERNAL_ERROR: 'INTERNAL_ERROR'
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]
