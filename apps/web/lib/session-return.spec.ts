/**
 * @jest-environment jsdom
 */
import { StorageKeys } from '@platform/api-client'

import {
  expiredLoginPath,
  forgetReturnPath,
  isSessionExpiredReason,
  rememberReturnPath,
  safeReturnPath,
  takeReturnPath
} from './session-return'

describe('safeReturnPath', () => {
  it('accepts a path of this app and drops the query and the fragment', () => {
    expect(safeReturnPath('/finance/dsr-seller')).toBe('/finance/dsr-seller')
    expect(safeReturnPath('/s/abc/inbox?next=/x#frag')).toBe('/s/abc/inbox')
  })

  it.each([
    ['protocol-relative', '//evil.example.com'],
    ['protocol-relative with a path', '//evil.example.com/s/a'],
    ['backslash host', '/\\evil.example.com'],
    ['backslash after a slash', '/a\\..\\..\\evil'],
    ['slash and tab', '/\t/evil.example.com'],
    ['absolute https', 'https://evil.example.com'],
    ['absolute http', 'http://evil.example.com/s/a'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:text/html,x'],
    ['no leading slash', 'evil.example.com'],
    ['encoded protocol-relative', '%2f%2fevil.example.com'],
    ['encoded slashes after a slash', '/%2f%2fevil.example.com'],
    ['encoded backslash', '/%5Cevil.example.com'],
    ['double encoded slashes', '/%252f%252fevil.example.com'],
    ['encoded control character', '/%0d%0a/evil.example.com'],
    ['empty', ''],
    ['the login itself', '/login'],
    ['the session handlers', '/auth/refresh'],
    ['the magic link page', '/login/verify'],
    ['a dot segment that leaves //host', '/..//evil.example.com'],
    ['an encoded dot segment that leaves //host', '/.%2e//evil.example.com'],
    ['a dot segment after a directory', '/a/..//evil.example.com'],
    ['a current-directory segment that leaves //host', '/.//evil.example.com'],
    ['an invitation, whose address holds its secret', '/invitations/secret-token'],
    ['the public data request', '/compliance/dsr/request']
  ])('refuses %s', (_name, value) => {
    expect(safeReturnPath(value)).toBeNull()
  })

  it('refuses what is not a string and what is too long', () => {
    expect(safeReturnPath(null)).toBeNull()
    expect(safeReturnPath(undefined)).toBeNull()
    expect(safeReturnPath({ toString: () => '/a' })).toBeNull()
    expect(safeReturnPath(`/${'a'.repeat(600)}`)).toBeNull()
  })
})

describe('the return path across the sign-in', () => {
  beforeEach(() => {
    window.localStorage.clear()
    jest.useRealTimers()
  })

  it('remembers the path and gives it back once', () => {
    rememberReturnPath('/finance/dsr-seller')
    expect(takeReturnPath()).toBe('/finance/dsr-seller')
    expect(takeReturnPath()).toBeNull()
  })

  it('does not overwrite what it holds with the login or with something unsafe', () => {
    rememberReturnPath('/finance/dsr-seller')
    rememberReturnPath('/login')
    rememberReturnPath('//evil.example.com')
    expect(takeReturnPath()).toBe('/finance/dsr-seller')
  })

  it('re-checks what it reads: a value planted in storage is not followed', () => {
    window.localStorage.setItem(
      StorageKeys.RETURN_TO,
      JSON.stringify({ path: '//evil.example.com', at: Date.now() })
    )
    expect(takeReturnPath()).toBeNull()
    expect(window.localStorage.getItem(StorageKeys.RETURN_TO)).toBeNull()
  })

  it('ignores garbage in storage', () => {
    window.localStorage.setItem(StorageKeys.RETURN_TO, 'not json')
    expect(takeReturnPath()).toBeNull()
  })

  it('refuses a time in the future', () => {
    window.localStorage.setItem(
      StorageKeys.RETURN_TO,
      JSON.stringify({ path: '/s/a/orders', userId: null, at: Date.now() + 60_000 })
    )
    expect(takeReturnPath()).toBeNull()
  })

  it('forgets a path that waited too long', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T10:00:00Z'))
    rememberReturnPath('/finance/dsr-seller')
    jest.setSystemTime(new Date('2026-11-30T11:00:00Z'))
    expect(takeReturnPath()).toBeNull()
  })

  it('forgets on demand', () => {
    rememberReturnPath('/finance/dsr-seller')
    forgetReturnPath()
    expect(takeReturnPath()).toBeNull()
  })

  it('stores only the path, never the query or the fragment', () => {
    rememberReturnPath('/s/a/inbox?token=secret#token=secret')
    expect(window.localStorage.getItem(StorageKeys.RETURN_TO)).not.toContain('secret')
  })

  it('survives a storage that throws', () => {
    const spy = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(takeReturnPath()).toBeNull()
    spy.mockRestore()
  })
})

describe('who the path belongs to', () => {
  beforeEach(() => {
    window.localStorage.clear()
    jest.useRealTimers()
  })

  it('gives the path to the same person and to nobody else', () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    expect(takeReturnPath('user-b')).toBeNull()
    rememberReturnPath('/s/a/orders', 'user-a')
    expect(takeReturnPath('user-a')).toBe('/s/a/orders')
  })

  it('gives the path to whoever signs in when the person was not known', () => {
    rememberReturnPath('/s/a/orders')
    expect(takeReturnPath('user-b')).toBe('/s/a/orders')
  })

  it('keeps what the first place wrote when others notice the same end a moment later', () => {
    rememberReturnPath('/s/a/orders/9', 'user-a')
    rememberReturnPath('/', null)
    expect(takeReturnPath('user-a')).toBe('/s/a/orders/9')
  })

  it('completes who it was when the first place did not know', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T10:00:00Z'))
    rememberReturnPath('/s/a/orders/9', null)
    rememberReturnPath('/', 'user-a')
    expect(takeReturnPath('user-b')).toBeNull()
    rememberReturnPath('/s/a/orders/9', null)
    rememberReturnPath('/', 'user-a')
    expect(takeReturnPath('user-a')).toBe('/s/a/orders/9')
  })

  it('does not take the place of a person who is already known', () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    rememberReturnPath('/', 'user-b')
    expect(takeReturnPath('user-b')).toBeNull()
    rememberReturnPath('/s/a/orders', 'user-a')
    rememberReturnPath('/', 'user-b')
    expect(takeReturnPath('user-a')).toBe('/s/a/orders')
  })

  it('lets a later end of a session replace an old one', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-30T10:00:00Z'))
    rememberReturnPath('/s/a/orders', 'user-a')
    jest.setSystemTime(new Date('2026-11-30T10:05:00Z'))
    rememberReturnPath('/s/a/customers', 'user-a')
    expect(takeReturnPath('user-a')).toBe('/s/a/customers')
  })
})

describe('expiredLoginPath', () => {
  beforeEach(() => window.localStorage.clear())

  it('remembers where the person was and names the reason in the login address', () => {
    window.history.pushState(null, '', '/finance/dsr-seller?x=1')
    const target = expiredLoginPath()
    expect(isSessionExpiredReason(new URL(target, 'http://x.test').search)).toBe(true)
    expect(target.startsWith('/login?')).toBe(true)
    expect(takeReturnPath()).toBe('/finance/dsr-seller')
  })

  it('recognises only the exact reason', () => {
    expect(isSessionExpiredReason('?reason=expired')).toBe(true)
    expect(isSessionExpiredReason('?reason=other')).toBe(false)
    expect(isSessionExpiredReason('')).toBe(false)
  })
})
