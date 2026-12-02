// Where the web looks for the phrase of each kind of conflict, and what still has none (docs/IMPLEMENTATION_PLAN.md,
// "Conflicts that read as an edit of someone else"). The two debt lists are in
// conflict-phrase-debt.json and can only shrink: they are compared with the ones of main.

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

// Files that send a kind the check cannot read where it is sent, with how many. Each was read: the helper that takes the
// kind types it with the values of its constant, so the compiler refuses a new one typed by hand
export const DYNAMIC_KIND_SENDERS: Record<string, number> = {
  'apps/api/src/modules/finance/finance-reconciliation.service.ts': 1,
  'apps/api/src/modules/finance/finance-tax-rates.service.ts': 1,
  'apps/api/src/modules/purchases/purchases.support.ts': 1
}
