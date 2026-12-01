/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import { ExcludedSubjectWarnings as Codes } from '@platform/core/domain'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { ExcludedSubjectWarnings } from './excluded-subject-warnings'

const catalogs = { es, en } as const

function renderCodes(locale: 'es' | 'en', codes: string[]): void {
  render(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]}>
      <ExcludedSubjectWarnings codes={codes} />
    </NextIntlClientProvider>
  )
}

describe('the warnings of a saved purchase from an excluded subject', () => {
  it.each([
    ['es', 'no tiene un emisor fiscal'],
    ['en', 'has no fiscal issuer']
  ] as const)('says in %s that nothing checked the record', (locale, words) => {
    renderCodes(locale, [Codes.NO_ISSUER_TO_CHECK])
    expect(screen.getByRole('status').textContent).toContain(words)
  })

  it('has words, in both languages, for every code of the core', () => {
    for (const messages of [es, en]) {
      const words = messages.finance.purchases.excludedSubject.warnings as Record<string, string>
      for (const code of Object.values(Codes)) expect(words[code]).toBeTruthy()
    }
  })

  it('shows nothing for no warning, and nothing for a code it has no words for', () => {
    renderCodes('es', [])
    expect(screen.queryByRole('status')).toBeNull()
    renderCodes('es', ['something_new'])
    expect(screen.queryByRole('status')).toBeNull()
    expect(document.body.textContent).not.toContain('something_new')
  })
})
