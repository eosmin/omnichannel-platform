/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import type { FiscalProviderView } from '@platform/api-client'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { IssuerForm } from './issuer-form'

jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../providers/store-context', () => ({
  useStore: () => ({ storeId: 's1', can: () => true })
}))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const catalogs = { es, en } as const

const provider = (id: string, contingency: string | null): FiscalProviderView =>
  ({
    id,
    countryCode: 'XX',
    manifest: {
      requiredIssuerFields: [],
      credentialKeys: [],
      environments: ['sandbox']
    },
    contingency,
    annexes: []
  }) as unknown as FiscalProviderView

function renderForm(locale: 'es' | 'en', providers: FiscalProviderView[]): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale={locale} messages={catalogs[locale]}>
        <IssuerForm providers={providers} issuer={null} canManage onSaved={() => undefined} />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

describe('what the issuer form says about the contingency of a provider', () => {
  it.each(['es', 'en'] as const)(
    'says it in %s for a provider the page has words for, whatever language the api used',
    locale => {
      renderForm(locale, [provider('simulator', 'The simulator keeps the document queued.')])
      const text = screen.getByTestId('fiscal-contingency').textContent ?? ''
      expect(text).toContain(
        locale === 'es'
          ? 'El simulador deja el documento en cola'
          : 'The simulator keeps the document queued and answers on a later attempt.'
      )
      if (locale === 'es') expect(text).not.toContain('The simulator')
    }
  )

  it('shows what a provider the page has no words for says of itself, as it came', () => {
    renderForm('es', [provider('other-provider', 'Lo que dice el proveedor.')])
    expect(screen.getByTestId('fiscal-contingency').textContent).toContain(
      'Lo que dice el proveedor.'
    )
  })

  it('shows nothing when there is nothing to say', () => {
    renderForm('es', [provider('other-provider', null)])
    expect(screen.queryByTestId('fiscal-contingency')).toBeNull()
  })
})
