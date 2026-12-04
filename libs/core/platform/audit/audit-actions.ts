// AuditAction values intentionally overlap with Events values where the same thing is both a
// domain event and an audited action; they are separate constants because not every event is
// audited and not every audited action is an event.
export const AuditAction = {
  // Auth
  USER_LOGIN: 'user.login',
  USER_LOGIN_FAILED: 'user.login_failed',
  USER_LOGOUT: 'user.logout',
  MAGIC_LINK_REQUESTED: 'user.magic_link_requested',
  MAGIC_LINK_CONSUMED: 'user.magic_link_consumed',
  SESSION_FAMILY_REVOKED: 'user.session_family_revoked',
  SESSION_REFRESH_GRACE: 'user.session_refresh_grace',
  ACCOUNT_PROFILE_UPDATED: 'user.profile_updated',
  ACCOUNT_PREFERENCES_UPDATED: 'user.preferences_updated',

  // Tenancy
  ORGANIZATION_CREATED: 'organization.created',
  ORGANIZATION_UPDATED: 'organization.updated',
  STORE_CREATED: 'store.created',
  STORE_UPDATED: 'store.updated',
  STORE_DELETED: 'store.deleted',
  MEMBER_INVITED: 'member.invited',
  INVITATION_REVOKED: 'member.invitation_revoked',
  INVITATION_RESENT: 'member.invitation_resent',
  MEMBER_JOINED: 'member.joined',
  MEMBER_REMOVED: 'member.removed',
  MEMBER_SUSPENDED: 'member.suspended',
  MEMBER_REACTIVATED: 'member.reactivated',
  ROLE_CHANGED: 'member.role_changed',
  ROLE_CREATED: 'role.created',
  ROLE_UPDATED: 'role.updated',
  ROLE_DELETED: 'role.deleted',
  PERMISSION_DENIED: 'permission.denied',
  TENANT_ACCESS_DENIED: 'tenant.access_denied',

  // Data access (sensitive reads)
  CUSTOMER_VIEWED: 'customer.viewed',
  CUSTOMER_EXPORTED: 'customer.exported',
  CONVERSATION_EXPORTED: 'conversation.exported',
  ORDER_EXPORTED: 'order.exported',
  ANALYTICS_EXPORTED: 'analytics.exported',
  MEDIA_BULK_DOWNLOADED: 'media.bulk_downloaded',
  // Scheduled analytics reports: the figures of a store leave by email to the addresses the report names
  REPORT_CREATED: 'report.created',
  REPORT_UPDATED: 'report.updated',
  REPORT_DELETED: 'report.deleted',
  REPORT_SENT: 'report.sent',
  // The runner turned a report off by itself: the person it was made for lost the right to take the figures out (reason in the metadata)
  REPORT_DISABLED: 'report.disabled',
  MEDIA_INFECTED: 'media.infected',
  MEDIA_UNSCANNABLE: 'media.unscannable',
  AUDIT_LOG_VIEWED: 'audit_log.viewed',
  AUDIT_LOG_EXPORTED: 'audit_log.exported',
  // Written by purge_audit_logs() itself (the database function the cold export deletes through), never by the application
  AUDIT_LOG_PURGED: 'audit_log.purged',

  // The nightly jobs of the worker, one entry for each run with the counts of what it deleted (never the rows nor who they belonged to).
  // The retention run is of one store (its entry carries the store, so the viewer of that store reads it); the platform cleanup and the
  // sweep of erased customers run over the whole platform and their entries have no store (the tenant viewer does not read them)
  RETENTION_RUN: 'retention.run',
  // One batch of that run, written in the transaction that deletes its rows: the category and how many (counts only)
  RETENTION_BATCH_DELETED: 'retention.batch_deleted',
  PLATFORM_CLEANUP_RUN: 'platform_cleanup.run',
  ERASED_CUSTOMER_SWEEP_RUN: 'customer.erased_sweep_run',

  // Data modification
  CUSTOMER_DELETED: 'customer.deleted',
  // The personal data of a customer was erased (Step 7.2); the entry carries counts, never the data
  CUSTOMER_ERASED: 'customer.erased',
  // The data that hangs from an erased customer (messages, files, names in notifications) was all cleared: the date that the erasure was done (counts only)
  CUSTOMER_ERASED_DATA_CLEARED: 'customer.erased_data_cleared',
  // One batch of that clearing, written in the transaction of the batch: the category and how many rows (counts only)
  CUSTOMER_ERASED_DATA_BATCH_CLEARED: 'customer.erased_data_batch_cleared',
  CUSTOMER_MERGED: 'customer.merged',
  CUSTOMER_UNMERGED: 'customer.unmerged',
  // The nightly cleanup removed a merge past its window, and with it the absorbed customer unless the merge was undone (ids only)
  CUSTOMER_MERGE_PURGED: 'customer.merge_purged',
  CUSTOMER_NOTE_DELETED: 'customer.note_deleted',
  CUSTOMER_CAUTION_SET: 'customer.caution_set',
  CUSTOMER_CAUTION_CLEARED: 'customer.caution_cleared',
  ORDER_CANCELLED: 'order.cancelled',
  // A product was made, and a product, or one of its variants, was changed: the general entry that names who did it (a person, or
  // an installation as the system), with the NAMES of the fields the request set (`fields`) and never their values, as a name or a description is text
  PRODUCT_CREATED: 'product.created',
  PRODUCT_UPDATED: 'product.updated',
  PRODUCT_DELETED: 'product.deleted',
  PRODUCT_VARIANT_DELETED: 'product.variant_deleted',
  // The price a product or variant is sold at changed (old and new, in cents)
  PRODUCT_PRICE_CHANGED: 'product.price_changed',
  // The reference cost changed (old and new, in cents): it is the margin the finance module will read
  PRODUCT_COST_CHANGED: 'product.cost_changed',
  // The tax treatment or the tax rate of a product (TDD_18 §7): what an order charges and the books owe
  PRODUCT_TAX_CHANGED: 'product.tax_changed',
  CONVERSATION_DELETED: 'conversation.deleted',
  BULK_ACTION_EXECUTED: 'conversation.bulk_action',
  // A person resolved a conversation, and took it back with the Undo of the toast: the thread keeps no
  // trace of an Undo inside its window, so this log is where both facts live, with who and when
  CONVERSATION_RESOLVED: 'conversation.resolved',
  CONVERSATION_RESOLVE_UNDONE: 'conversation.resolve_undone',
  // The Undo of a resolution that the thread did not take back (the window was over, or another person
  // asked): it is a reopening, and the thread says so with its own line
  CONVERSATION_REOPENED: 'conversation.reopened',

  // Orders (TDD_17 §3)
  ORDER_CONFIRMED: 'order.confirmed',
  MESSAGE_DELETED: 'message.deleted',
  MESSAGE_DISCARDED: 'message.discarded',
  MESSAGE_DELETED_CONTENT_VIEWED: 'message.deleted_content_viewed',
  // A message a plugin wrote through its key (the actor is the platform; the plugin and its installation are in the metadata)
  MESSAGE_PLUGIN_SENT: 'message.plugin_sent',
  // What a plugin did to a message of the team or of a customer that is not a new one (the operation is on the metadata)
  MESSAGE_PLUGIN_CHANGED: 'message.plugin_changed',
  ORDER_MESSAGE_SENT: 'order.message_sent',
  ORDER_MESSAGE_NOT_SENT: 'order.message_not_sent',
  ORDER_TEMPLATE_UPDATED: 'order.template_updated',
  ORDER_TEMPLATE_DELETED: 'order.template_deleted',
  ORDER_PRICE_OVERRIDDEN: 'order.price_overridden',
  ORDER_DISCOUNT_APPLIED: 'order.discount_applied',
  ORDER_PRICE_APPROVAL_REQUESTED: 'order.price_approval_requested',
  ORDER_PRICE_APPROVED: 'order.price_approved',
  ORDER_PRICE_REJECTED: 'order.price_rejected',
  ORDER_CREATED: 'order.created',
  // Fields changed by an edit: the names, never the values of the notes (those have their own actions)
  ORDER_UPDATED: 'order.updated',
  ORDER_STATUS_CHANGED: 'order.status_changed',
  // The scheduled delivery day moved (old and new day, decision D18)
  ORDER_SCHEDULE_CHANGED: 'order.schedule_changed',
  // The two internal notes: the old and the new text, because the audit log is where an edit of a note is found
  ORDER_INTERNAL_NOTE_CHANGED: 'order.internal_note_changed',
  ORDER_PACKING_NOTE_CHANGED: 'order.packing_note_changed',
  // A payment was recorded by hand, and its status moved (the v1.2 orders carry no online payment)
  ORDER_PAYMENT_RECORDED: 'order.payment_recorded',
  ORDER_PAYMENT_STATUS_CHANGED: 'order.payment_status_changed',

  // Inventory (TDD_16 §3)
  WAREHOUSE_CREATED: 'warehouse.created',
  WAREHOUSE_UPDATED: 'warehouse.updated',
  INVENTORY_ADJUSTED: 'inventory.adjusted',
  // A draft transfer made or changed (the lines and the warehouses): what the TDD does not name but §8 asks for
  // ("every mutation is audited")
  TRANSFER_CREATED: 'transfer.created',
  TRANSFER_UPDATED: 'transfer.updated',
  TRANSFER_DISPATCHED: 'transfer.dispatched',
  TRANSFER_RECEIVED: 'transfer.received',
  TRANSFER_CLOSED_WITH_SHORTAGE: 'transfer.closed_with_shortage',
  TRANSFER_CANCELLED: 'transfer.cancelled',
  COUNT_CREATED: 'count.created',
  COUNT_STARTED: 'count.started',
  COUNT_LINES_UPDATED: 'count.lines_updated',
  COUNT_SUBMITTED: 'count.submitted',
  COUNT_REOPENED: 'count.reopened',
  COUNT_APPLIED: 'count.applied',
  COUNT_CANCELLED: 'count.cancelled',

  // Shipping, returns and remittances (TDD_17 §3)
  CARRIER_CONNECTED: 'carrier.connected',
  CARRIER_UPDATED: 'carrier.updated',
  // The commission or the rates of a carrier connection changed: money the owner agreed with the carrier, kept with its old and new values
  CARRIER_FEES_CHANGED: 'carrier.fees_changed',
  CARRIER_DISCONNECTED: 'carrier.disconnected',
  // The balance of prepaid guides and the benefit policy of a connection (TDD_17 §4.18): money the owner paid and rules agreed with the carrier
  CARRIER_GUIDE_PURCHASE_RECORDED: 'carrier_guide.purchase_recorded',
  CARRIER_GUIDE_PURCHASE_VOIDED: 'carrier_guide.purchase_voided',
  CARRIER_GUIDE_ADJUSTED: 'carrier_guide.adjusted',
  CARRIER_GUIDE_POLICY_CHANGED: 'carrier_guide.policy_changed',
  CARRIER_STATUS_MAPPING_CHANGED: 'carrier.status_mapping_changed',
  CARRIER_WEBHOOK_SECRET_ROTATED: 'carrier.webhook_secret_rotated',
  SHIPMENT_CREATED: 'shipment.created',
  SHIPMENT_CANCELLED: 'shipment.cancelled',
  SHIPMENT_CANCEL_REQUESTED: 'shipment.cancel_requested',
  SHIPMENT_STATUS_SET_MANUALLY: 'shipment.status_set_manually',
  PICKUP_REQUESTED: 'pickup.requested',
  PICKUP_MODIFIED: 'pickup.modified',
  PICKUP_CANCELLED: 'pickup.cancelled',
  RETURN_CREATED: 'return.created',
  RETURN_APPROVED: 'return.approved',
  RETURN_REJECTED: 'return.rejected',
  RETURN_CANCELLED: 'return.cancelled',
  RETURN_IN_TRANSIT: 'return.in_transit',
  RETURN_RECEIVED: 'return.received',
  RETURN_REFUND_RECORDED: 'return.refund_recorded',
  RETURN_COMPLETED: 'return.completed',
  RETURN_RECEIVED_BY_SCAN: 'return.received_by_scan',
  RETURN_RECEPTION_BATCH_COMPLETED: 'return.reception_batch_completed',
  BULK_LABELS_REQUESTED: 'bulk_labels.requested',
  SHIPMENT_LABELS_MERGED: 'shipment.labels_merged',
  REMITTANCE_IMPORTED: 'remittance.imported',
  REMITTANCE_CONFIRMED: 'remittance.confirmed',
  REMITTANCE_VOIDED: 'remittance.voided',
  REMITTANCE_DIFFERENCE_WRITTEN_OFF: 'remittance.difference_written_off',
  // A person decided the surplus of a line of a remittance: the decision (approve or reject) and its reason code are in the metadata
  REMITTANCE_SURPLUS_DECIDED: 'remittance.surplus_decided',
  STORE_PREFERENCES_UPDATED: 'store_preferences.updated',

  // Security configuration
  API_KEY_CREATED: 'api_key.created',
  API_KEY_REVOKED: 'api_key.revoked',
  WEBHOOK_CREATED: 'webhook.created',
  WEBHOOK_UPDATED: 'webhook.updated',
  WEBHOOK_DELETED: 'webhook.deleted',
  // A call to the plugin API the guard refused (a key that is not valid, an installation that is off, a scope or a permission the plugin
  // lacks): the platform is the actor, the installation and the reason are on the metadata, never the key; capped per window
  PLUGIN_API_DENIED: 'plugin.api_denied',
  PLUGIN_REGISTERED: 'plugin.registered',
  PLUGIN_MANIFEST_UPDATED: 'plugin.manifest_updated',
  PLUGIN_DELETED: 'plugin.deleted',
  PLUGIN_ARCHIVED: 'plugin.archived',
  PLUGIN_INSTALLED: 'plugin.installed',
  PLUGIN_SETUP_CODE_ISSUED: 'plugin.setup_code_issued',
  PLUGIN_SETUP_COMPLETED: 'plugin.setup_completed',
  PLUGIN_SCOPES_UPDATED: 'plugin.scopes_updated',
  PLUGIN_REVOKED: 'plugin.revoked',
  PLUGIN_COMMAND_SECRET_ROTATED: 'plugin.command_secret_rotated',
  PLUGIN_API_KEY_ROTATED: 'plugin.api_key_rotated',
  PLUGIN_WIDGET_VISIBILITY_CHANGED: 'plugin.widget_visibility_changed',
  CHANNEL_CONNECTED: 'channel.connected',
  CHANNEL_DISCONNECTED: 'channel.disconnected',
  CHANNEL_TOKEN_UPDATED: 'channel.token_updated',
  CHANNEL_RENAMED: 'channel.renamed',
  // A store took an account that another store had disconnected (the row of that store is renamed, not deleted)
  CHANNEL_ACCOUNT_TAKEN: 'channel.account_taken',
  WIDGET_ORIGINS_CHANGED: 'channel.widget_origins_changed',
  WIDGET_PRE_CHAT_CHANGED: 'channel.widget_pre_chat_changed',
  SETTINGS_CHANGED: 'settings.changed',
  ROUTING_RULE_CHANGED: 'routing_rule.changed',
  RETENTION_CHANGED: 'retention.changed',

  // Finance (TDD_18 §3). The entry is itself the audit of the money (user, time, source, hash); these rows are the
  // mutations around it. FINANCE_SETUP_COMPLETED and FINANCE_PAYMENT_ACCOUNT_CHANGED are not in the TDD list: §9.3
  // asks that every mutation write an audit row, and these two are mutations it did not name.
  FINANCE_SETUP_COMPLETED: 'finance.setup_completed',
  FINANCE_SETTINGS_CHANGED: 'finance.settings_changed',
  FINANCE_ACCOUNT_CREATED: 'finance.account_created',
  FINANCE_ACCOUNT_UPDATED: 'finance.account_updated',
  FINANCE_ACCOUNT_DEACTIVATED: 'finance.account_deactivated',
  FINANCE_ROLE_MAPPED: 'finance.role_mapped',
  FINANCE_TAX_RATE_CHANGED: 'finance.tax_rate_changed',
  FINANCE_PAYMENT_ACCOUNT_CHANGED: 'finance.payment_account_changed',
  FINANCE_PERIOD_OPENED: 'finance.period_opened',
  FINANCE_PERIOD_DELETED: 'finance.period_deleted',
  // Closing and reopening a month (TDD_18 §5, Step 4B.8): the reopen carries who, when and why; the CSVs and the chain check an auditor takes
  FINANCE_PERIOD_CLOSED: 'finance.period_closed',
  FINANCE_PERIOD_REOPENED: 'finance.period_reopened',
  FINANCE_EXPORTED: 'finance.exported',
  FINANCE_BOOK_LAYOUT_CHANGED: 'finance.book_layout_changed',
  FINANCE_BOOK_FROZEN: 'finance.book_frozen',
  FINANCE_CHAIN_VERIFIED: 'finance.chain_verified',
  FINANCE_CHAIN_RESOLVE_REQUESTED: 'finance.chain_resolve_requested',
  // What the check a person asked for found, written by the worker that ran it (N-B8-1)
  FINANCE_CHAIN_RESOLVE_CHECKED: 'finance.chain_resolve_checked',
  FINANCE_ENTRY_POSTED_MANUAL: 'finance.entry_posted_manual',
  FINANCE_ENTRY_REVERSED: 'finance.entry_reversed',
  FINANCE_POSTING_RETRIED: 'finance.posting_retried',
  FINANCE_POSTING_DISMISSED: 'finance.posting_dismissed',
  // Fiscal documents (TDD_18 §8): the issuer's settings (field names only, never the credentials), a retry and an invalidation
  FISCAL_ISSUER_CHANGED: 'fiscal.issuer_changed',
  FISCAL_DOCUMENT_RETRIED: 'fiscal.document_retried',
  // A person gave up a refused invoice of an excluded subject (D16-B); the audit row names the document, never the seller or a free text
  FISCAL_DOCUMENT_ABANDONED: 'fiscal.document_abandoned',
  FISCAL_DOCUMENT_RECEIVER_CHANGED: 'fiscal.document_receiver_changed',
  FISCAL_DOCUMENT_VOIDED: 'fiscal.document_voided',
  FISCAL_DOCUMENT_REPLACED: 'fiscal.document_replaced',
  // The invoice of an excluded subject was made from a record of the purchases (D20c): ids only, never the seller
  FISCAL_PURCHASE_INVOICE_ISSUED: 'fiscal.purchase_invoice_issued',
  // A contingency of the issuer (Step 4B.7c-7): opened (by a person or by the lifecycle), ended, and reported to the authority
  FISCAL_CONTINGENCY_ENTERED: 'fiscal.contingency_entered',
  FISCAL_CONTINGENCY_ENDED: 'fiscal.contingency_ended',
  FISCAL_CONTINGENCY_REPORTED: 'fiscal.contingency_reported',
  FISCAL_BATCH_SENT: 'fiscal.batch_sent',
  FISCAL_BATCH_PROCESSED: 'fiscal.batch_processed',
  // A person gives a lot up as an incident (D16-B): the documents the authority holds are accepted, the others are refused with a way out
  FISCAL_BATCH_ABANDONED: 'fiscal.batch_abandoned',
  FISCAL_CONTINGENCY_REPORT_ASKED: 'fiscal.contingency_report_asked',
  // A person gives up the report of a contingency: its documents go out the normal way
  FISCAL_CONTINGENCY_ABANDONED: 'fiscal.contingency_abandoned',
  // The fiscal data of a customer (field names only, never the values), and every read of it by a person
  FISCAL_CUSTOMER_DATA_CHANGED: 'fiscal.customer_data_changed',
  FISCAL_CUSTOMER_DATA_CLEARED: 'fiscal.customer_data_cleared',
  FISCAL_EVIDENCE_READ: 'fiscal.evidence_read',
  // The files of an accepted document given to its receiver (route and reason only, never the receiver's data), or nothing could carry them
  FISCAL_DELIVERY_SENT: 'fiscal.delivery_sent',
  FISCAL_DELIVERY_NOT_SENT: 'fiscal.delivery_not_sent',
  // A person recorded that they gave the files to the receiver by hand (the means only, never the receiver's data)
  FISCAL_DELIVERY_HANDED_OVER: 'fiscal.delivery_handed_over',
  // A document went into a file of tickets to be printed (which is not handing it to its receiver)
  FISCAL_TICKET_BATCHED: 'fiscal.ticket_batched',
  // A file of the periodic return (an annex of the monthly VAT return) was taken out: who, the month, which annex and how many rows, never a row
  FISCAL_ANNEX_EXPORTED: 'fiscal.annex_exported',
  // A sealed fiscal value sealed again with the current key after a rotation (the platform is the actor; the kind and the row, never the value)
  FISCAL_VALUE_RESEALED: 'fiscal.value_resealed',
  // A sealed credential, secret or address outside the fiscal area sealed again with the current key after a rotation (the platform is the actor; the column and the row, never the value)
  CREDENTIALS_VALUE_RESEALED: 'credentials.value_resealed',
  FISCAL_ISSUER_CHANGE_CONFIRMED: 'fiscal.issuer_change_confirmed',
  FINANCE_TRANSACTION_RECORDED: 'finance.transaction_recorded',
  FINANCE_TRANSACTION_VOIDED: 'finance.transaction_voided',
  FINANCE_TRANSACTION_DOCUMENT_ATTACHED: 'finance.transaction_document_attached',
  // Suppliers, purchase orders and what they owe (TDD_18 §3, Step 4B.5)
  SUPPLIER_CREATED: 'supplier.created',
  SUPPLIER_UPDATED: 'supplier.updated',
  PURCHASE_ORDER_CREATED: 'purchase_order.created',
  PURCHASE_ORDER_UPDATED: 'purchase_order.updated',
  PURCHASE_ORDER_ORDERED: 'purchase_order.ordered',
  PURCHASE_ORDER_RECEIVED: 'purchase_order.received',
  // The data of the supplier's document of a receipt completed, or the receipt marked as left out of the annex of purchases (D4b)
  PURCHASE_RECEIPT_DOCUMENT_COMPLETED: 'purchase_receipt.document_completed',
  // The document of a receipt that an exported annex held, changed on purpose: the previous and the current values, the reason, the months
  PURCHASE_RECEIPT_DOCUMENT_RECTIFIED: 'purchase_receipt.document_rectified',
  PURCHASE_ORDER_CLOSED: 'purchase_order.closed',
  EXCLUDED_SUBJECT_PURCHASE_RECORDED: 'excluded_subject_purchase.recorded',
  // A record voided: its reason, and the exported months that held it when it was rectified (ids and codes, never the seller)
  EXCLUDED_SUBJECT_PURCHASE_VOIDED: 'excluded_subject_purchase.voided',
  PURCHASE_ORDER_CANCELLED: 'purchase_order.cancelled',
  SUPPLIER_PAID: 'supplier.paid',
  SUPPLIER_PAYMENT_VOIDED: 'supplier.payment_voided',
  // A supplier gave back part or all of a payment (the bank returned it, it bounced), and that return was voided
  SUPPLIER_PAYMENT_RETURNED: 'supplier.payment_returned',
  SUPPLIER_PAYMENT_RETURN_VOIDED: 'supplier.payment_return_voided',
  FINANCE_BANK_STATEMENT_IMPORTED: 'finance.bank_statement_imported',
  FINANCE_RECONCILIATION_CONFIRMED: 'finance.reconciliation_confirmed',
  FINANCE_RECONCILIATION_GROUP_CONFIRMED: 'finance.reconciliation_group_confirmed',
  FINANCE_RECONCILIATION_REJECTED: 'finance.reconciliation_rejected',
  FINANCE_RECONCILIATION_UNDONE: 'finance.reconciliation_undone',

  // The person switched off the notification email with the one-click link (no store: the choice is theirs in every store). The
  // metadata names only the scope; never the address or the token
  NOTIFICATION_EMAIL_UNSUBSCRIBED: 'notification.email_unsubscribed',

  // Compliance
  DSR_CREATED: 'dsr.created',
  DSR_VERIFIED: 'dsr.verified',
  DSR_ERASURE_COMPLETED: 'dsr.erasure_completed',
  DSR_EXPORT_COMPLETED: 'dsr.export_completed',
  DSR_REJECTED: 'dsr.rejected',
  DSR_APPROVED: 'dsr.approved',
  DSR_CANCELLED: 'dsr.cancelled',
  DSR_EXPIRED: 'dsr.expired',
  // An approved erasure the sweep did not carry out and gave back to the review queue (reason in the metadata)
  DSR_ERASURE_RETURNED: 'dsr.erasure_returned',
  DSR_NOTICE_FAILED: 'dsr.notice_failed',
  DSR_EXPORT_FAILED: 'dsr.export_failed',
  DSR_EXPORT_DOWNLOADED: 'dsr.export_downloaded',
  DSR_EXPORT_PURGED: 'dsr.export_purged',
  DSR_DEADLINE_ALERTED: 'dsr.deadline_alerted',
  // The seller's data request (DSR-seller PR 2a): opened, with the number of purchases found (never the seller), closed as retained, and the
  // decision to leave an unreadable seller out of the index (who and when; no data of the seller)
  DSR_SELLER_REQUESTED: 'dsr.seller_requested',
  DSR_SELLER_LOOKUP_EMPTY: 'dsr.seller_lookup_empty',
  DSR_SELLER_RETAINED: 'dsr.seller_retained',
  SELLER_INDEX_UNREADABLE_SETTLED: 'seller_index.unreadable_settled',
  // The sellers erased when the retention of their purchases ended (DSR-seller PR 3): the organization and the counts, never a seller or a hash
  DSR_SELLER_ERASED: 'dsr.seller_erased',
  // The key of the public form: made, replaced (the old one stops at once) or switched off. The metadata holds the last four characters of
  // the new key and never the whole of it
  DSR_FORM_KEY_CREATED: 'dsr.form_key_created',
  DSR_FORM_KEY_ROTATED: 'dsr.form_key_rotated',
  DSR_FORM_KEY_REVOKED: 'dsr.form_key_revoked',
  CONSENT_RECORDED: 'consent.recorded'
} as const

export type AuditActionType = (typeof AuditAction)[keyof typeof AuditAction]
