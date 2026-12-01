import type { QueryClient } from '@tanstack/react-query'

import {
  type AccountProfile,
  AppPaths,
  LOGIN_REASON_EXPIRED,
  LOGIN_REASON_PARAM,
  QueryKeys,
  StorageKeys
} from '@platform/api-client'

import { accessFor, RouteAccess } from './route-access'

const MAX_PATH_LENGTH = 512
// A path that waited longer than this is not where the person still wants to be
const RETURN_TTL_MS = 30 * 60 * 1000
const MAX_DECODE_ROUNDS = 3
// A page that is open with no session (the login, the invitations, the handlers of the session, the public data requests)
// is not a screen the person was signed in on: returning to it would loop, or would keep a secret of its address
const isPublicPage = (pathname: string): boolean => accessFor(pathname, false) === RouteAccess.ALLOW

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some(character => {
    const code = character.charCodeAt(0)
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
  })
const BASE_ORIGIN = 'http://return.invalid'

// Does the text, in any of its decoded forms, start a path that a browser reads as another host
// (`//host`, `/\host`) or hold a backslash or a control character anywhere?
function hidesAnotherHost(value: string): boolean {
  let current = value
  for (let round = 0; round <= MAX_DECODE_ROUNDS; round += 1) {
    if (current.startsWith('//') || current.startsWith('/\\')) return true
    if (current.includes('\\') || hasControlCharacter(current)) return true
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      return true
    }
    if (decoded === current) return false
    current = decoded
  }
  return true // Still changing after several rounds: not a path anyone wrote
}

// The only thing the sign-in may send a person back to: a path of this same origin. Anything that
// could leave it (another host, a scheme, a backslash, an encoded form of those) gives null. The
// query and the fragment are dropped: the return needs the screen, and neither may carry data.
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) return null
  if (!value.startsWith('/') || hidesAnotherHost(value)) return null
  let url: URL
  try {
    url = new URL(value, BASE_ORIGIN)
  } catch {
    return null
  }
  if (url.origin !== BASE_ORIGIN || hidesAnotherHost(url.pathname)) return null
  if (isPublicPage(url.pathname)) return null
  return url.pathname
}

// Two sign-ins closer than this are the same end of a session, noticed by several places at once
const SAME_END_MS = 5000

type Stored = { path: string; userId: string | null; at: number }

function readStored(): Stored | null {
  let raw: string | null
  try {
    raw = window.localStorage.getItem(StorageKeys.RETURN_TO)
  } catch {
    return null
  }
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { path, userId, at } = parsed as { path?: unknown; userId?: unknown; at?: unknown }
  const safe = safeReturnPath(path)
  if (safe === null || typeof at !== 'number') return null
  if (userId !== null && typeof userId !== 'string') return null
  return { path: safe, userId: userId ?? null, at }
}

// localStorage, not sessionStorage: the sign-in link opens in another tab. Only a path is kept (no
// token, no form, no link of the sign-in) with who was signed in, so that another person who signs in
// next on the same browser is not sent to a screen of the first one. The first place that notices the
// end of a session decides: the others, a moment later, keep what it wrote.
export function rememberReturnPath(path: string, userId: string | null = null): void {
  const safe = safeReturnPath(path)
  if (safe === null) return
  const held = readStored()
  if (held !== null && Date.now() - held.at < SAME_END_MS) {
    // The first place that noticed may not have known who it was: whoever knows completes it
    if (held.userId === null && userId !== null) writeStored({ ...held, userId })
    return
  }
  writeStored({ path: safe, userId, at: Date.now() })
}

function writeStored(value: Stored): void {
  try {
    window.localStorage.setItem(StorageKeys.RETURN_TO, JSON.stringify(value))
  } catch {
    // Not remembering costs the person a click: "/" takes them to their store
  }
}

export function forgetReturnPath(): void {
  try {
    window.localStorage.removeItem(StorageKeys.RETURN_TO)
  } catch {
    // Nothing remembered, nothing to forget
  }
}

export function holdsReturnPath(): boolean {
  return readStored() !== null
}

// Reads it once: whatever happens, it is gone afterwards. `userId` is the person who signed in now:
// a path that belonged to another person is not given.
export function takeReturnPath(signedInUserId: string | null = null): string | null {
  const held = readStored()
  forgetReturnPath()
  if (held === null || Date.now() - held.at > RETURN_TTL_MS || held.at > Date.now()) return null
  if (held.userId !== null && held.userId !== signedInUserId) return null
  return held.path
}

export function isSessionExpiredReason(search: string): boolean {
  return new URLSearchParams(search).get(LOGIN_REASON_PARAM) === LOGIN_REASON_EXPIRED
}

// Where a session that ended is sent: the login, told why, after remembering the screen the person
// was on. Called more than once for the same end (several places notice it): the first call counts.
export function expiredLoginPath(userId: string | null = null): string {
  rememberReturnPath(window.location.pathname, userId)
  return AppPaths.loginExpired
}

// Who is signed in as far as the cache knows, before it is cleared (null when the page opened with a dead session)
export function cachedUserId(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<AccountProfile>(QueryKeys.session)?.id ?? null
}
