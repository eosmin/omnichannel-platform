import { AppPaths } from '@platform/api-client'
import { type Permission, ClientPermissions } from '@platform/core/auth'

import { type SettingsEntry, visibleEntries as visibleStoreEntries } from './store-entries'

// The store pages live in their own module so that the store navigation, which every screen of the
// store loads, does not carry the organization and account lists with it
export { type SettingsEntry, storeSettingsEntries } from './store-entries'

export const SettingsAreas = {
  STORE: 'store',
  ORG: 'org',
  ACCOUNT: 'account',
  FINANCE: 'finance'
} as const
export type SettingsArea = (typeof SettingsAreas)[keyof typeof SettingsAreas]

export const ORG_SETTINGS_ENTRIES: readonly SettingsEntry[] = [
  {
    id: 'stores',
    labelKey: 'stores',
    href: AppPaths.org.stores,
    permission: ClientPermissions.ORG_MANAGE_STORES
  },
  {
    id: 'warehouses',
    labelKey: 'warehouses',
    href: AppPaths.org.warehouses,
    permission: ClientPermissions.INVENTORY_VIEW
  },
  {
    id: 'transfers',
    labelKey: 'transfers',
    href: AppPaths.org.transfers,
    permission: ClientPermissions.INVENTORY_MANAGE_TRANSFERS,
    // A receiver holds only the permission to receive: either one opens the page
    or: ClientPermissions.INVENTORY_RECEIVE_TRANSFERS
  },
  {
    id: 'counts',
    labelKey: 'counts',
    href: AppPaths.org.counts,
    permission: ClientPermissions.INVENTORY_MANAGE_COUNTS,
    // An approver holds only the permission to apply: either one opens the page
    or: ClientPermissions.INVENTORY_APPLY_COUNTS
  },
  {
    id: 'profile',
    labelKey: 'profile',
    href: AppPaths.org.profile,
    permission: ClientPermissions.SETTINGS_VIEW
  }
]

// The books of the organization (TDD_18 §12), an area of their own. Each later page of Step 4B.9 adds its entry with its permission.
export const FINANCE_SETTINGS_ENTRIES: readonly SettingsEntry[] = [
  {
    id: 'accounts',
    labelKey: 'accounts',
    href: AppPaths.finance.accounts,
    permission: ClientPermissions.FINANCE_VIEW
  },
  {
    id: 'journal',
    labelKey: 'journal',
    href: AppPaths.finance.journal,
    permission: ClientPermissions.FINANCE_VIEW_JOURNAL
  },
  {
    id: 'transactions',
    labelKey: 'transactions',
    href: AppPaths.finance.transactions,
    permission: ClientPermissions.FINANCE_VIEW_JOURNAL
  },
  {
    id: 'taxes',
    labelKey: 'taxes',
    href: AppPaths.finance.taxes,
    permission: ClientPermissions.FINANCE_VIEW
  },
  {
    id: 'periods',
    labelKey: 'periods',
    href: AppPaths.finance.periods,
    permission: ClientPermissions.FINANCE_VIEW
  },
  {
    id: 'reports',
    labelKey: 'reports',
    href: AppPaths.finance.reports,
    permission: ClientPermissions.FINANCE_VIEW
  },
  {
    id: 'reconciliation',
    labelKey: 'reconciliation',
    href: AppPaths.finance.reconciliation,
    permission: ClientPermissions.FINANCE_RECONCILE
  },
  {
    id: 'settings',
    labelKey: 'settings',
    href: AppPaths.finance.settings,
    permission: ClientPermissions.FINANCE_VIEW
  },
  // Purchases (Step 4B.9a-4): the api's own routes, which ask finance:manage_purchases (and finance:move_money to pay), not the books
  {
    id: 'suppliers',
    labelKey: 'suppliers',
    href: AppPaths.finance.suppliers,
    permission: ClientPermissions.FINANCE_MANAGE_PURCHASES
  },
  {
    id: 'purchases',
    labelKey: 'purchases',
    href: AppPaths.finance.purchases,
    permission: ClientPermissions.FINANCE_MANAGE_PURCHASES
  },
  {
    id: 'excludedSubjectPurchases',
    labelKey: 'excludedSubjectPurchases',
    href: AppPaths.finance.excludedSubjectPurchases,
    permission: ClientPermissions.FINANCE_MANAGE_PURCHASES
  },
  {
    id: 'dsrSeller',
    labelKey: 'dsrSeller',
    href: AppPaths.finance.dsrSeller,
    permission: ClientPermissions.FINANCE_MANAGE_PURCHASES,
    // The api asks for both on every route of the seller's data requests
    and: [ClientPermissions.CUSTOMERS_DSR_REVIEW]
  },
  {
    id: 'payables',
    labelKey: 'payables',
    href: AppPaths.finance.payables,
    permission: ClientPermissions.FINANCE_MANAGE_PURCHASES,
    or: ClientPermissions.FINANCE_MOVE_MONEY
  },
  // Fiscal documents (Step 4B.9b-2): the api's own routes, which ask fiscal:view, not the books
  {
    id: 'fiscal',
    labelKey: 'fiscal',
    href: AppPaths.finance.fiscal,
    permission: ClientPermissions.FISCAL_VIEW
  },
  // The annexes of the monthly return: the api asks for the fiscal documents and for the two permissions of the financial files, and reads
  // the documents of every store (it says so itself when the person cannot)
  {
    id: 'fiscalAnnexes',
    labelKey: 'fiscalAnnexes',
    href: AppPaths.finance.fiscalAnnexes,
    permission: ClientPermissions.FISCAL_VIEW,
    and: [ClientPermissions.FINANCE_VIEW, ClientPermissions.FINANCE_EXPORT]
  },
  {
    id: 'fiscalIssuer',
    labelKey: 'fiscalIssuer',
    href: AppPaths.finance.fiscalIssuer,
    permission: ClientPermissions.FISCAL_VIEW
  },
  // The statements, the lists with age and the legal books (Step 4B.9b-3): the api asks for finance:view_reports (and finance:export to
  // take a file or to read a legal book, which the page of the books says itself)
  {
    id: 'statements',
    labelKey: 'statements',
    href: AppPaths.finance.statements,
    permission: ClientPermissions.FINANCE_VIEW_REPORTS
  },
  {
    id: 'aging',
    labelKey: 'aging',
    href: AppPaths.finance.aging,
    permission: ClientPermissions.FINANCE_VIEW_REPORTS
  },
  {
    id: 'books',
    labelKey: 'books',
    href: AppPaths.finance.books,
    permission: ClientPermissions.FINANCE_VIEW_REPORTS
  },
  // The VAT of a range and the margin by product (Step 4B.9b-4a): the api asks finance:view for the VAT (and finance:export for its
  // file) and finance:view_reports for the margin
  {
    id: 'vat',
    labelKey: 'vat',
    href: AppPaths.finance.vat,
    permission: ClientPermissions.FINANCE_VIEW
  },
  {
    id: 'margin',
    labelKey: 'margin',
    href: AppPaths.finance.margin,
    permission: ClientPermissions.FINANCE_VIEW_REPORTS
  }
]

export const ACCOUNT_SETTINGS_ENTRIES: readonly SettingsEntry[] = [
  { id: 'profile', labelKey: 'profile', href: AppPaths.account.profile, permission: null },
  {
    id: 'preferences',
    labelKey: 'preferences',
    href: AppPaths.account.preferences,
    permission: null
  },
  {
    id: 'notifications',
    labelKey: 'notifications',
    href: AppPaths.account.notifications,
    permission: null
  },
  { id: 'security', labelKey: 'security', href: AppPaths.account.security, permission: null }
]

// What the person may open. An entry with `or` opens for either permission (the page of the counts: who counts or who
// approves); the rest is the rule of the store list
export function visibleEntries(
  entries: readonly SettingsEntry[],
  can: (permission: Permission) => boolean
): SettingsEntry[] {
  const alternative = (entry: SettingsEntry): boolean =>
    entry.or !== undefined &&
    entry.permission !== null &&
    can(entry.or) &&
    (entry.and ?? []).every(permission => can(permission))
  // An entry that its second permission does not allow stays out whichever one opened the page
  return entries.filter(
    entry =>
      (alternative(entry) && (entry.also === undefined || can(entry.also))) ||
      visibleStoreEntries([entry], can).length > 0
  )
}

// The page to open when the area itself is opened ("/org", "/s/x/settings"): the first one the
// person may see, or null when there is none
export function firstVisibleHref(
  entries: readonly SettingsEntry[],
  can: (permission: Permission) => boolean
): string | null {
  return visibleEntries(entries, can)[0]?.href ?? null
}
