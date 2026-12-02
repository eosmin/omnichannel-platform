// Where the web looks for the phrase of each kind of conflict, and what still has none (docs/IMPLEMENTATION_PLAN.md,
// "Conflicts that read as an edit of someone else"). The two debt lists can only shrink.

// Object of kinds in libs/core -> the message groups where the web looks. A kind passes with a phrase in one of them
export const CONFLICT_PHRASE_GROUPS: Record<string, readonly string[]> = {
  CountConflicts: ['counts.conflicts'],
  ExcludedSubjectConflicts: ['finance.purchases.excludedSubject.conflicts'],
  FinanceConflicts: [
    'errorDetails.conflicts',
    'finance.entry.reverse.conflicts',
    'finance.reconciliation.conflicts',
    'finance.transactions.receipt.refusals',
    'products.conflicts'
  ],
  InventoryConflicts: ['errorDetails.conflicts'],
  OrderConflicts: [
    'errorDetails.conflicts',
    'orders.bulk.report.reasons',
    'finance.fiscal.delivery.reasons'
  ],
  ProductConflicts: ['products.conflicts'],
  PurchaseConflicts: ['finance.purchases.conflicts'],
  WarehouseConflicts: ['errorDetails.conflicts']
}

// Kinds no screen of ours reads: sent as `reason` to a plugin, never as a conflict to the web
export const NOT_FOR_THE_WEB: readonly string[] = ['PluginIdempotencyConflicts']

export const CONFLICT_KIND_DEBT: readonly string[] = [
  'FinanceConflicts.chain_no_open_incident',
  'FinanceConflicts.already_set_up',
  'FinanceConflicts.account_code_in_use',
  'FinanceConflicts.account_limit',
  'FinanceConflicts.account_in_use_by_setting',
  'FinanceConflicts.default_payment_account',
  'FinanceConflicts.tax_rate_code_in_use',
  'FinanceConflicts.tax_rate_limit',
  'FinanceConflicts.tax_rate_is_default',
  'FinanceConflicts.tax_rate_in_use_by_product',
  'FinanceConflicts.tax_rate_account_type',
  'FinanceConflicts.tax_rate_account_has_history',
  'FinanceConflicts.role_has_history',
  'FinanceConflicts.role_target_in_use',
  'FinanceConflicts.transaction_key_reused',
  'FinanceConflicts.transaction_already_voided',
  'FinanceConflicts.transaction_kind_changed',
  'FinanceConflicts.transaction_changed',
  'InventoryConflicts.idempotency_key_reused',
  'OrderConflicts.product_inactive',
  'OrderConflicts.variant_inactive',
  'OrderConflicts.variant_required',
  'OrderConflicts.delivered_in_the_future',
  'OrderConflicts.delivered_before_shipped',
  'OrderConflicts.delivered_before_accounting_start',
  'WarehouseConflicts.code_in_use',
  'WarehouseConflicts.inactive'
]

export const BARE_CONFLICT_DEBT: Record<string, number> = {
  'apps/api/src/modules/api-keys/api-keys.service.ts': 1,
  'apps/api/src/modules/carrier-guides/carrier-guides.service.ts': 2,
  'apps/api/src/modules/carriers/carrier-connections.service.ts': 1,
  'apps/api/src/modules/carriers/carrier-status-mappings.service.ts': 2,
  'apps/api/src/modules/channels/channel-connections.service.ts': 11,
  'apps/api/src/modules/channels/plugin-channel-connections.service.ts': 3,
  'apps/api/src/modules/compliance/dsr-form.service.ts': 1,
  'apps/api/src/modules/compliance/dsr-seller-index.service.ts': 1,
  'apps/api/src/modules/conversations/conversation-start.service.ts': 2,
  'apps/api/src/modules/conversations/conversation-tags.service.ts': 1,
  'apps/api/src/modules/customers/customer-merge.service.ts': 2,
  'apps/api/src/modules/customers/customers.service.ts': 2,
  'apps/api/src/modules/customers/identities.service.ts': 1,
  'apps/api/src/modules/fiscal/fiscal-annex-constancy.service.ts': 1,
  'apps/api/src/modules/fiscal/fiscal-annex-month-hold.ts': 1,
  'apps/api/src/modules/fiscal/fiscal-hand-delivery.service.ts': 6,
  'apps/api/src/modules/invitations/invitations.service.ts': 1,
  'apps/api/src/modules/plugins/plugin-command-secret.service.ts': 1,
  'apps/api/src/modules/plugins/plugin-idempotency.interceptor.ts': 1,
  'apps/api/src/modules/remittances/remittance-profiles.service.ts': 2,
  'apps/api/src/modules/routing/routing-rules.service.ts': 2,
  'apps/api/src/modules/settings/settings.support.ts': 1,
  'apps/api/src/modules/settings/snippets.service.ts': 1,
  'apps/api/src/modules/settings/tags.service.ts': 1,
  'apps/api/src/modules/team/invitations.service.ts': 1,
  'apps/api/src/modules/team/members.service.ts': 3,
  'apps/api/src/modules/team/roles.service.ts': 2,
  'apps/api/src/modules/tenant-webhooks/tenant-webhooks.service.ts': 2,
  'apps/api/src/modules/warehouses/warehouses.service.ts': 1,
  'apps/api/src/modules/widget/widget-settings.service.ts': 1,
  'libs/core/customer-erasure/src/customer-erasure.service.ts': 1,
  'libs/core/finance/src/ledger.service.ts': 1,
  'libs/core/messaging/src/changes/message-changes.service.ts': 12,
  'libs/core/messaging/src/conversations/conversations.service.ts': 6,
  'libs/core/messaging/src/customers/customers.support.ts': 1,
  'libs/core/messaging/src/messages/media-refetch.service.ts': 4,
  'libs/core/messaging/src/messages/messages.service.ts': 9,
  'libs/core/messaging/src/reactions/agent-reactions.service.ts': 2,
  'libs/core/messaging/src/routing/routing.service.ts': 2,
  'libs/fiscal/runtime/src/fiscal-annex.service.ts': 4,
  'libs/fiscal/runtime/src/fiscal-evidence.service.ts': 2,
  'libs/plugins/runtime/src/remote-channel-plugin.ts': 1
}
