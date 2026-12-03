/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'

import type { SettingsEntry } from '../../lib/settings/entries'

import { SettingsFrame } from './settings-frame'

let pathname = ''
jest.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: jest.fn() })
}))
jest.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const entries: SettingsEntry[] = [
  { id: 'purchases', labelKey: 'purchases', href: '/finance/purchases', permission: 'p' },
  {
    id: 'excluded',
    labelKey: 'excludedSubjectPurchases',
    href: '/finance/purchases/excluded-subject',
    permission: 'p'
  },
  { id: 'fiscal', labelKey: 'fiscal', href: '/finance/fiscal', permission: 'p' },
  {
    id: 'fiscalAnnexes',
    labelKey: 'fiscalAnnexes',
    href: '/finance/fiscal/annexes',
    permission: 'p'
  },
  { id: 'fiscalIssuer', labelKey: 'fiscalIssuer', href: '/finance/fiscal/issuer', permission: 'p' },
  { id: 'payables', labelKey: 'payables', href: '/finance/payables', permission: 'p' }
] as unknown as SettingsEntry[]

const currentOf = (path: string): string[] => {
  pathname = path
  const { unmount } = render(
    <SettingsFrame area={'finance'} entries={entries}>
      <p>page</p>
    </SettingsFrame>
  )
  const current = screen
    .getAllByRole('link')
    .filter(link => link.getAttribute('aria-current') === 'page')
    .map(link => link.getAttribute('href') ?? '')
  unmount()
  return current
}

describe('the entry marked as current', () => {
  it('is the one whose address is the longest start of the path, only one', () => {
    expect(currentOf('/finance/purchases/excluded-subject')).toEqual([
      '/finance/purchases/excluded-subject'
    ])
    expect(currentOf('/finance/purchases/abc')).toEqual(['/finance/purchases'])
    expect(currentOf('/finance/purchases')).toEqual(['/finance/purchases'])
    // The fiscal pages sit under /finance/fiscal: each marks itself and not the parent
    expect(currentOf('/finance/fiscal')).toEqual(['/finance/fiscal'])
    expect(currentOf('/finance/fiscal/issuer')).toEqual(['/finance/fiscal/issuer'])
    expect(currentOf('/finance/fiscal/annexes')).toEqual(['/finance/fiscal/annexes'])
    expect(currentOf('/finance/payables')).toEqual(['/finance/payables'])
    expect(currentOf('/finance/elsewhere')).toEqual([])
  })
})

// jsdom has no layout: the boxes are given by hand. On a phone the navigation is one row that scrolls sideways
describe('the current entry of a navigation wider than the phone', () => {
  const rect = (left: number, width: number): DOMRect => ({ left, width }) as DOMRect

  afterEach(() => jest.restoreAllMocks())

  it('is brought into view, moving the row and nothing else', () => {
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.tagName === 'UL') return rect(16, 368)
      return this.getAttribute('aria-current') === 'page' ? rect(371, 76) : rect(0, 0)
    })
    jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(368)
    pathname = '/finance/payables'
    const frame = (
      <SettingsFrame area={'finance'} entries={entries}>
        <p>page</p>
      </SettingsFrame>
    )
    const view = render(frame)
    // Its centre (371 + 38) goes to the centre of the row (16 + 184)
    expect(screen.getByRole('list').scrollLeft).toBe(209)
    // Another page of the same frame: the row moves again (the stubbed box adds the same distance)
    pathname = '/finance/fiscal'
    view.rerender(
      <SettingsFrame area={'finance'} entries={entries}>
        <p>another page</p>
      </SettingsFrame>
    )
    expect(screen.getByRole('list').scrollLeft).toBe(418)
  })
})
