import { AppPaths, StoreSettingsSections } from '@platform/api-client'
import { type Permission, ClientPermissions } from '@platform/core/auth'

// One page of a settings area (TDD_09 §13). `permission` is what the api asks for the page's own
// read; null is a page of the person's own account, which needs none. The list holds only pages that
// exist: each later step adds its entry together with its page.
export interface SettingsEntry {
  id: string
  // The key under settings.nav.<area>
  labelKey: string
  href: string
  permission: Permission | null
  // A second permission the page needs to read its own data, when the api asks one the entry does not
  also?: Permission
  // More permissions the page needs, ALL of them (the api asks for each on the same call): the entry is shown only to who holds the
  // permission and every one of these
  and?: readonly Permission[]
  // Another permission that opens the page in place of `permission`. Only the organization list uses it, and
  // `visibleEntries` of `entries.ts` reads it: the store navigation, which every screen of the store loads, does not
  or?: Permission
}

export function storeSettingsEntries(storeId: string): SettingsEntry[] {
  return [
    {
      id: StoreSettingsSections.GENERAL,
      labelKey: 'general',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.GENERAL),
      // The page reads and writes the store through organizations.storeById
      permission: ClientPermissions.ORG_MANAGE_STORES
    },
    {
      id: StoreSettingsSections.CHANNELS,
      labelKey: 'channels',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.CHANNELS),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.PLUGINS,
      labelKey: 'plugins',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.PLUGINS),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.TEAM,
      labelKey: 'team',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.TEAM),
      permission: ClientPermissions.TEAM_VIEW
    },
    {
      id: StoreSettingsSections.ROUTING,
      labelKey: 'routing',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.ROUTING),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.BUSINESS_HOURS,
      labelKey: 'businessHours',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.BUSINESS_HOURS),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.TAGS,
      labelKey: 'tags',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.TAGS),
      permission: ClientPermissions.SETTINGS_VIEW,
      // The api lists them for who may see conversations
      also: ClientPermissions.CONVERSATIONS_VIEW
    },
    {
      id: StoreSettingsSections.SNIPPETS,
      labelKey: 'snippets',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.SNIPPETS),
      permission: ClientPermissions.SETTINGS_VIEW,
      // The api lists them for who may see conversations
      also: ClientPermissions.CONVERSATIONS_VIEW
    },
    {
      id: StoreSettingsSections.INBOX,
      labelKey: 'inbox',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.INBOX),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.SAFETY,
      labelKey: 'safety',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.SAFETY),
      permission: ClientPermissions.SETTINGS_VIEW,
      // The api reads the settings for who may see conversations: every screen asks them
      also: ClientPermissions.CONVERSATIONS_VIEW
    },
    {
      id: StoreSettingsSections.INVENTORY,
      labelKey: 'inventory',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.INVENTORY),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.ORDER_TEMPLATES,
      labelKey: 'orderMessages',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.ORDER_TEMPLATES),
      permission: ClientPermissions.SETTINGS_VIEW,
      // The api lists the templates for who may see orders
      also: ClientPermissions.ORDERS_VIEW
    },
    {
      id: StoreSettingsSections.RETURNS,
      labelKey: 'returns',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.RETURNS),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.PREFERENCES,
      labelKey: 'preferences',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.PREFERENCES),
      permission: ClientPermissions.SETTINGS_VIEW
    },
    {
      id: StoreSettingsSections.CARRIERS,
      labelKey: 'carriers',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.CARRIERS),
      // The api reads the connections with shipping:view; the page's controls ask settings:manage_carriers
      permission: ClientPermissions.SHIPPING_VIEW
    },
    {
      id: StoreSettingsSections.WEBHOOKS,
      labelKey: 'webhooks',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.WEBHOOKS),
      // The api asks this for every call of the page, the list included
      permission: ClientPermissions.SETTINGS_MANAGE_WEBHOOKS
    },
    {
      id: StoreSettingsSections.API_KEYS,
      labelKey: 'apiKeys',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.API_KEYS),
      permission: ClientPermissions.SETTINGS_MANAGE_API_KEYS
    },
    {
      id: StoreSettingsSections.RETENTION,
      labelKey: 'retention',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.RETENTION),
      permission: ClientPermissions.SETTINGS_MANAGE_RETENTION
    },
    {
      id: StoreSettingsSections.DATA_REQUESTS,
      labelKey: 'dataRequests',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.DATA_REQUESTS),
      // The api asks this for every call of the page: the queue, one request and each decision
      permission: ClientPermissions.CUSTOMERS_DSR_REVIEW
    },
    {
      id: StoreSettingsSections.AUDIT_LOG,
      labelKey: 'auditLog',
      href: AppPaths.store.settings(storeId, StoreSettingsSections.AUDIT_LOG),
      // The api asks this for every call of the page: the list, one entry and the file
      permission: ClientPermissions.ORG_VIEW_AUDIT_LOG
    }
  ]
}

// What the person may open. The api still decides every request: this only spares them a link that
// ends in a refusal.
export function visibleEntries(
  entries: readonly SettingsEntry[],
  can: (permission: Permission) => boolean
): SettingsEntry[] {
  return entries.filter(
    entry =>
      (entry.permission === null || can(entry.permission)) &&
      (entry.also === undefined || can(entry.also)) &&
      (entry.and ?? []).every(permission => can(permission))
  )
}
