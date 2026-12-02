import { type BrowserContext, expect, test as base } from '@playwright/test'

import { brokenTextsIn } from './broken-text'
import { FORWARDED_FOR, newClientIp } from './client-ip'
import { answeredCookieConsent } from './cookie-consent'
import { API_URL, WEB_URL } from './env'

const SERVICE_ORIGINS = new Set([new URL(WEB_URL).origin, new URL(API_URL).origin])

// Makes the context reach the web app and the api from an address of its own. For a context that a
// spec opens by hand (browser.newContext); the contexts of `test` already have it. Returns the way to
// change the address: the api limits each route to 100 requests a minute for each address, and a spec that
// keeps one session for many cases (the inbox) asks for a new address before each, so that its cases do
// not share one minute of that limit (the limit itself is a control that stays as it is).
export async function reachServicesFromOwnAddress(context: BrowserContext): Promise<() => void> {
  let ip = newClientIp()
  // The cookie banner is the subject of its own spec only; anywhere else it would stand over what a spec clicks
  await context.addCookies([answeredCookieConsent])
  await context.route(
    url => SERVICE_ORIGINS.has(url.origin),
    route => route.continue({ headers: { ...route.request().headers(), [FORWARDED_FOR]: ip } })
  )
  return () => {
    const previous = ip
    do ip = newClientIp()
    while (ip === previous)
  }
}

// `test` of the specs: every context reaches the web app and the api from an address of its own
export const test = base.extend<{ brokenTextGuard: void }>({
  context: async ({ context }, use) => {
    await reachServicesFromOwnAddress(context)
    await use(context)
  },
  // Every context of the browser still open when the case ends, the ones a spec opens by hand too.
  // It asks for `context` so that this runs before that one is closed
  brokenTextGuard: [
    async ({ browser, context: _context }, use) => {
      await use()
      const found = await Promise.all(browser.contexts().map(open => brokenTextsIn(open, WEB_URL)))
      expect(found.flat(), 'words of a message left unfilled').toEqual([])
    },
    { auto: true }
  ]
})

export { expect } from '@playwright/test'
