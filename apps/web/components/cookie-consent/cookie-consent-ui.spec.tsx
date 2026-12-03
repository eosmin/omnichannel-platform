/**
 * @jest-environment jsdom
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { fireEvent, render, screen } from '@testing-library/react'

import CookieConsentUi from './cookie-consent-ui'

// The same function at every render, as the real hook gives: the banner reads the cookie again when it changes
jest.mock('next-intl', () => {
  const t = (key: string): string => key
  return { useTranslations: () => t }
})
jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  recordCookieConsent: () => new Promise(() => undefined)
}))
jest.mock('../../lib/api', () => ({ apiClient: {} }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), info: jest.fn() } }))

// The banner is fixed over the bottom of the window: the page must be able to scroll what lies under it into view
describe('the room the cookie banner takes', () => {
  let height = 220
  let resized: () => void = () => undefined
  const observe = jest.fn()
  const disconnect = jest.fn()
  const room = (): string => document.documentElement.style.getPropertyValue('--cookie-room')
  const forget = (): void => {
    for (const cookie of document.cookie.split(';'))
      document.cookie = `${cookie.split('=')[0]?.trim() ?? ''}=; max-age=0; path=/`
  }

  beforeEach(() => {
    jest.clearAllMocks()
    forget()
    height = 220
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height)
    window.ResizeObserver = class {
      constructor(callback: () => void) {
        resized = callback
      }
      observe = observe
      unobserve = jest.fn()
      disconnect = disconnect
    } as unknown as typeof ResizeObserver
  })
  afterEach(() => jest.restoreAllMocks())

  const shown = async (): Promise<ReturnType<typeof render>> => {
    const view = render(<CookieConsentUi openPanelOnMount={false} />)
    await screen.findByRole('button', { name: 'reject' })
    return view
  }

  it('is said while the banner shows, follows its height and is given back once it is answered', async () => {
    await shown()
    // The height of the banner and the gap under it (bottom-4)
    expect(room()).toBe('calc(220px + 1rem)')
    expect(observe).toHaveBeenCalledWith(screen.getByRole('region'))
    height = 300
    resized()
    expect(room()).toBe('calc(300px + 1rem)')
    fireEvent.click(screen.getByRole('button', { name: 'reject' }))
    expect(room()).toBe('')
    expect(disconnect).toHaveBeenCalled()
  })

  it('is given back when the banner leaves unanswered', async () => {
    const view = await shown()
    view.unmount()
    expect(room()).toBe('')
  })

  it('is not taken from a visitor who already answered', async () => {
    const first = await shown()
    fireEvent.click(screen.getByRole('button', { name: 'reject' }))
    first.unmount()
    render(<CookieConsentUi openPanelOnMount={false} />)
    expect(screen.queryByRole('button', { name: 'reject' })).toBeNull()
    expect(room()).toBe('')
  })

  // jsdom has no stylesheet: the rules that spend the room are read from the source. The boxes are measured in
  // `apps/web-e2e/specs/cookie-consent.spec.ts`
  it('is spent on a phone on screen only, and by the inbox down to a floor', () => {
    const css = readFileSync(join(__dirname, '../../app/globals.css'), 'utf8')
    const rules = /@media screen and \(width < 48rem\) \{([^@]*)\n\}/.exec(css)?.[1] ?? ''
    expect(rules).toMatch(/scroll-padding-bottom: var\(--cookie-room, 0px\)/)
    expect(rules).toMatch(/\bpadding-bottom: var\(--cookie-room, 0px\);\s*\}\s*$/)
    expect(css.match(/var\(--cookie-room/g)).toHaveLength(2)
    const frame = readFileSync(join(__dirname, '../shell/app-frame.tsx'), 'utf8')
    expect(frame).toContain(
      'h-dvh overflow-clip max-md:h-[max(20rem,calc(100dvh-var(--cookie-room,0px)))]'
    )
  })
})
