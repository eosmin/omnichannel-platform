import { C807_BASE_URLS, C807_TRACKING_HOSTS } from './c807-constants'

describe('C807 tracking hosts', () => {
  it('cover the host of every environment', () => {
    for (const base of Object.values(C807_BASE_URLS)) {
      const host = new URL(base).hostname
      expect(
        C807_TRACKING_HOSTS.some(allowed => host === allowed || host.endsWith(`.${allowed}`))
      ).toBe(true)
    }
  })
})
