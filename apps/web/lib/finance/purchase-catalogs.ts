import type { FiscalProviderView } from '@platform/api-client'

// The coded fields of a purchase from an excluded subject, by the names the manifest of the fiscal provider uses (the same as the keys of the
// draft of the form). The screen knows these names and never a value: the lists come from the provider.
export const PurchaseCodedFields = {
  SELLER_DOCUMENT_TYPE: 'sellerDocumentType',
  OPERATION_TYPE: 'operationType',
  EXPENSE_CLASS: 'expenseClass',
  SECTOR: 'sector',
  COST_TYPE: 'costType'
} as const
export type PurchaseCodedField = (typeof PurchaseCodedFields)[keyof typeof PurchaseCodedFields]

export interface PurchaseCatalogOption {
  readonly code: string
  readonly label: string
}

// The list the provider's manifest says a coded field is chosen from, or null when the field is typed: no provider read, a provider that
// declares nothing for it, or a name its own catalogs do not have. Every option of the list is offered: which combinations are valid is
// the provider's to say when the purchase is sent (the api answers `classification_invalid`), so no table of rules is copied here.
export function purchaseCatalogOf(
  provider: FiscalProviderView | undefined,
  field: PurchaseCodedField
): readonly PurchaseCatalogOption[] | null {
  const manifest = provider?.manifest
  const name = manifest?.purchaseFieldCatalogs?.[field]
  if (name === undefined || manifest?.catalogs === undefined) return null
  // Own names only: a name that is a property of every object is not a list
  if (!Object.hasOwn(manifest.catalogs, name)) return null
  const options = manifest.catalogs[name]
  return options !== undefined && options.length > 0 ? options : null
}
