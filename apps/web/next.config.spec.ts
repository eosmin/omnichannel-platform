import createNextIntlPlugin from 'next-intl/plugin'

import { nextIntlOptions } from './lib/next-intl-options'
import nextConfig from './next.config'

// Next.js adds `X-Powered-By: Next.js` to dynamic pages unless this is off (QA SEG-1)
describe('the Next.js config', () => {
  it('sends no Referer and keeps nothing in a cache for the page of the one-click unsubscribe', async () => {
    const rules = (await nextConfig.headers?.()) ?? []
    const rule = rules.find(candidate => candidate.source === '/unsubscribe')
    expect(rule?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' }
      ])
    )
    // It comes AFTER the rule for every page, which it overrides key by key
    expect(rules.indexOf(rule as (typeof rules)[number])).toBeGreaterThan(0)
  })

  it('sends no Referer and keeps nothing in a cache for the public form of data requests (the key of the store is in the fragment)', async () => {
    const rules = (await nextConfig.headers?.()) ?? []
    const rule = rules.find(candidate => candidate.source === '/compliance/dsr/request')
    expect(rule?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' }
      ])
    )
    expect(rules.indexOf(rule as (typeof rules)[number])).toBeGreaterThan(0)
  })

  it('sends no Referer and keeps nothing in a cache for the page that confirms a data request (its token is in the fragment)', async () => {
    const rules = (await nextConfig.headers?.()) ?? []
    const rule = rules.find(candidate => candidate.source === '/compliance/dsr/verify')
    expect(rule?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' }
      ])
    )
    expect(rules.indexOf(rule as (typeof rules)[number])).toBeGreaterThan(0)
  })

  it('sends no Referer and keeps nothing in a cache for the page that hands over a data export (its token is in the fragment)', async () => {
    const rules = (await nextConfig.headers?.()) ?? []
    const rule = rules.find(candidate => candidate.source === '/compliance/dsr/export')
    expect(rule?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' }
      ])
    )
    expect(rules.indexOf(rule as (typeof rules)[number])).toBeGreaterThan(0)
  })

  // Without the loader of the catalogs the browser would get the ICU text and write it as it is:
  // both halves of the precompilation have to be there
  it('precompiles the messages in the production build: the loader and the formatter', () => {
    const built = createNextIntlPlugin(nextIntlOptions(true))({})
    expect(built.turbopack?.rules?.['*.json']).toMatchObject({
      condition: { path: './messages/**/*' },
      loaders: [{ loader: 'next-intl/extractor/catalogLoader' }]
    })
    expect(built.turbopack?.resolveAlias?.['use-intl/format-message']).toMatch(/format-only/)
    expect(nextIntlOptions(false)).toEqual({})
  })

  // Compiled, a missing argument is written as "undefined" and reported to nobody
  it('keeps the ICU parser outside the production build', () => {
    expect(nextConfig.turbopack?.resolveAlias?.['use-intl/format-message']).toBeUndefined()
  })

  it('does not tell which framework serves the pages', () => {
    expect(nextConfig.poweredByHeader).toBe(false)
  })
})
