'use client'

import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

import { ClientPermissions } from '@platform/core/auth'

import { DsrSellerIndexPanel } from '../../components/finance/dsr-seller-index-panel'
import { DsrSellerList } from '../../components/finance/dsr-seller-list'
import { DsrSellerOpenForm } from '../../components/finance/dsr-seller-open-form'
import { PurchasesGate } from '../../components/finance/purchases-gate'
import { useStore } from '../../components/providers/store-context'
import { PermissionDenied } from '../../components/settings/states'

// Finance → Purchases from an excluded subject → Seller's data requests (Step 7.2): where a person of the organization opens, approves, rejects
// and closes the requests of a seller for their data. The api asks for the permission of the purchases AND the one of the reviewers on every
// route, so the screen asks for both.
export function DsrSellerPage(): ReactElement {
  return (
    <PurchasesGate anyOf={[ClientPermissions.FINANCE_MANAGE_PURCHASES]}>
      <ReviewerGate />
    </PurchasesGate>
  )
}

function ReviewerGate(): ReactElement {
  const { can } = useStore()
  return can(ClientPermissions.CUSTOMERS_DSR_REVIEW) ? (
    <DsrSeller />
  ) : (
    <PermissionDenied permission={ClientPermissions.CUSTOMERS_DSR_REVIEW} />
  )
}

function DsrSeller(): ReactElement {
  const t = useTranslations('finance.dsrSeller')
  const { storeId } = useStore()
  return (
    <section className="flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </header>
      <DsrSellerIndexPanel storeId={storeId} />
      {/* A new store is a new form: nothing typed for one is kept for another */}
      <DsrSellerOpenForm key={storeId} storeId={storeId} />
      <DsrSellerList storeId={storeId} />
    </section>
  )
}
