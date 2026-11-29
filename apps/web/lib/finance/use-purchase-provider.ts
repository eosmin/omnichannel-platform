'use client'

import type { FiscalProviderView } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'

import { useStore } from '../../components/providers/store-context'
import { useFiscalIssuer, useFiscalProviders } from '../fiscal/use-fiscal'

// The fiscal provider of the store's issuer, read for the lists a purchase from an excluded subject is chosen from. Reading the issuer and the
// providers asks for `fiscal:view`; a person without it, a store with no issuer yet and a failed read all give `undefined`, and the form then
// takes the codes as typed text (the api says what is wrong in them), as it did before the lists existed.
export function usePurchaseProvider(storeId: string): FiscalProviderView | undefined {
  const { can } = useStore()
  const allowed = can(ClientPermissions.FISCAL_VIEW)
  const issuer = useFiscalIssuer(storeId, allowed)
  const providers = useFiscalProviders(storeId, allowed)
  const providerId = issuer.data?.providerId
  return providerId === undefined ? undefined : providers.data?.find(item => item.id === providerId)
}
