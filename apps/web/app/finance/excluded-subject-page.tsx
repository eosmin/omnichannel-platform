'use client'

import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

import { ClientPermissions } from '@platform/core/auth'

import { ExcludedSubjectForm } from '../../components/finance/excluded-subject-form'
import { ExcludedSubjectList } from '../../components/finance/excluded-subject-list'
import { PurchasesGate } from '../../components/finance/purchases-gate'
import { useStore } from '../../components/providers/store-context'

// Finance → Purchases from an excluded subject (D20b): the capture of what was paid to a seller who is not a taxpayer of the VAT, and the
// list of what was recorded. The api asks for finance:manage_purchases and shows the seller masked; the screen asks for the same permission.
export function ExcludedSubjectPage(): ReactElement {
  return (
    <PurchasesGate anyOf={[ClientPermissions.FINANCE_MANAGE_PURCHASES]}>
      <ExcludedSubject />
    </PurchasesGate>
  )
}

function ExcludedSubject(): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject')
  const { storeId } = useStore()
  return (
    <section className="flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </header>
      {/* A new store is a new form: nothing typed for one is kept for another */}
      <ExcludedSubjectForm key={storeId} storeId={storeId} />
      <ExcludedSubjectList storeId={storeId} />
    </section>
  )
}
