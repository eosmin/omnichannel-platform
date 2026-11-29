'use client'

import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

import type { FiscalProviderView } from '@platform/api-client'
import { PurchaseLimits } from '@platform/core/domain'

import { type PurchaseCodedField, purchaseCatalogOf } from '../../lib/finance/purchase-catalogs'

import { SelectField, TextField } from './fields'

// A coded field of the purchase: a select with the words of the provider's list when its manifest declares one for the field, else the code
// typed. A value the list does not have (a draft typed before the list was read) stays as the one option chosen, never dropped.
export function ExcludedSubjectCodedField({
  provider,
  field,
  label,
  value,
  fieldName,
  problem,
  onChange
}: {
  provider: FiscalProviderView | undefined
  field: PurchaseCodedField
  label: string
  value: string
  fieldName: string
  problem: string | null
  onChange: (value: string) => void
}): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject.fields')
  const options = purchaseCatalogOf(provider, field)
  if (options === null) {
    return (
      <TextField
        label={label}
        value={value}
        hint={t('codeHint')}
        maxLength={PurchaseLimits.DOCUMENT_CODE_MAX_LENGTH}
        inputMode="numeric"
        fieldName={fieldName}
        problem={problem}
        onChange={onChange}
      />
    )
  }
  const known = value === '' || options.some(option => option.code === value)
  return (
    <SelectField
      label={label}
      value={value}
      fieldName={fieldName}
      problem={problem}
      onChange={onChange}
    >
      <option value="">{t('choose')}</option>
      {known ? null : <option value={value}>{value}</option>}
      {options.map(option => (
        <option key={option.code} value={option.code}>
          {option.label}
        </option>
      ))}
    </SelectField>
  )
}
