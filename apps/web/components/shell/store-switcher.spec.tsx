/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import type { AccountMembership } from '@platform/api-client'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { StoreSwitcher } from './store-switcher'

const catalogs = { es, en } as const
const membership = (storeId: string, storeName: string): AccountMembership => ({
  storeId,
  storeName,
  role: 'admin',
  permissions: []
})

function renderSwitcher(
  locale: 'es' | 'en',
  currentStoreId: string | null
): ReturnType<typeof render> {
  return render(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]}>
      <StoreSwitcher
        memberships={[membership('s1', 'Tienda Centro'), membership('s2', 'Tienda Norte')]}
        currentStoreId={currentStoreId}
      />
    </NextIntlClientProvider>
  )
}

// WCAG 2.5.3 (label in name): the name a screen reader or a voice control gives the button contains the words drawn on it
describe.each(['es', 'en'] as const)('the store switcher in %s', locale => {
  it.each([
    ['with a store chosen', 's1'],
    ['with none chosen', null]
  ])('has a name that holds its visible text, %s', (_case, current) => {
    renderSwitcher(locale, current)
    const button = screen.getByRole('button')
    const visible = (button.textContent ?? '').trim()
    expect(visible).not.toBe('')
    const name = button.getAttribute('aria-label') ?? visible
    expect(name.toLowerCase()).toContain(visible.toLowerCase())
  })

  it('still says what the button does when a store is chosen', () => {
    renderSwitcher(locale, 's1')
    const name = screen.getByRole('button').getAttribute('aria-label') ?? ''
    expect(name).toContain('Tienda Centro')
    expect(name.length).toBeGreaterThan('Tienda Centro'.length + 3)
  })

  // The e2e (and whoever knew the old name) finds the button by the words "switch store", with a store chosen or not
  it.each([
    ['with a store chosen', 's1'],
    ['with none chosen', null]
  ])('still has the words of its old name in its name, %s', (_case, current) => {
    renderSwitcher(locale, current)
    const name = screen.getByRole('button').getAttribute('aria-label') ?? ''
    expect(name.toLowerCase()).toContain(catalogs[locale].shell.switchStore.toLowerCase())
  })
})
