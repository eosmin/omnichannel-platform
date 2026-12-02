import type { CredentialCipher } from './credential-cipher'

// The start check of the key of the credentials (Step 7.3): a key that is not the one that sealed the credentials makes every connection of every
// store open to nothing, and the platform learns it from the errors of the senders. At start the process compares a fingerprint of its key (never
// the key) with the one the platform remembered the last time it started.

export const CredentialsKeyVerdicts = {
  // Nothing remembered yet: this key is taken as the one (and remembered)
  FIRST_SEEN: 'first_seen',
  // The key of the last start
  SAME: 'same',
  // The remembered fingerprint is the one of the PREVIOUS key: a rotation of the key, as the runbook does it (the new one is remembered, and the old
  // one is kept as the key before the rotation)
  ROTATED: 'rotated',
  // The key before the last rotation, alone: a rotation rolled back, or a replica of the old configuration that starts during it
  ROLLED_BACK: 'rolled_back',
  // A different key, and not a rotation: what is sealed will not open
  MISMATCH: 'mismatch',
  // The memory could not be read: nothing is said of the key (Redis down is already a failed readiness on its own)
  UNVERIFIED: 'unverified'
} as const
export type CredentialsKeyVerdict =
  (typeof CredentialsKeyVerdicts)[keyof typeof CredentialsKeyVerdicts]

export interface CredentialsKeyDecision {
  verdict: CredentialsKeyVerdict
  // What to remember after the verdict, when it changes what is remembered: the fingerprint of the key in use and, on a rotation, the one of the key
  // that was in use before
  remember?: { current: string; before?: string }
}

export function credentialsKeyDecision(input: {
  // The fingerprint of the key of the last start, and the one of the key before the last rotation
  remembered: string | null
  rememberedBefore?: string | null
  current: string
  previous?: string
}): CredentialsKeyDecision {
  if (input.remembered === null) {
    return { verdict: CredentialsKeyVerdicts.FIRST_SEEN, remember: { current: input.current } }
  }
  if (input.remembered === input.current) return { verdict: CredentialsKeyVerdicts.SAME }
  if (input.previous !== undefined && input.remembered === input.previous) {
    return {
      verdict: CredentialsKeyVerdicts.ROTATED,
      remember: { current: input.current, before: input.previous }
    }
  }
  // The old key alone, after a rotation was made: it was the key of the platform until a moment ago, and the runbook has a way back to it
  if (input.rememberedBefore != null && input.rememberedBefore === input.current) {
    return { verdict: CredentialsKeyVerdicts.ROLLED_BACK }
  }
  return { verdict: CredentialsKeyVerdicts.MISMATCH }
}

// Where the platform remembers it (Redis, no expiry; the Redis of the platform must not evict keys without an expiry, see the runbook). Not a cache
// entry: it is the state of the platform, so it is not in `CacheKeys`
export const CREDENTIALS_KEY_CHECK_REDIS_KEY = Symbol('CREDENTIALS_KEY_CHECK_REDIS_KEY')
export const DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY = 'platform:credentials-key-check'
export const credentialsKeyBeforeRedisKey = (key: string): string => `${key}:before`

// The label and the text the fingerprint is made of: fixed, so that every process of every build makes the same one
export const CREDENTIALS_KEY_CHECK_LABEL = 'platform:credentials-key-check:v1'
export const CREDENTIALS_KEY_CHECK_TEXT = 'credentials-key-check'

// What the log says (no key, no fingerprint, no data)
export const CREDENTIALS_KEY_MISMATCH_MESSAGE =
  'the key of the credentials is not the one that sealed what the platform holds: every connection would open to nothing. Put back the right CREDENTIALS_ENCRYPTION_KEY, or follow docs/CREDENTIALS_KEY_ROTATION_RUNBOOK.md (a rotation sets the old key as CREDENTIALS_ENCRYPTION_KEY_PREVIOUS)'
export const CREDENTIALS_KEY_UNVERIFIED_MESSAGE =
  'the key of the credentials could not be checked against the one the platform remembers (the memory could not be read)'
export const CREDENTIALS_KEY_ROTATED_MESSAGE =
  'the key of the credentials is the new key of a rotation: remembered'
export const CREDENTIALS_KEY_ROLLED_BACK_MESSAGE =
  'the key of the credentials is the key from before the last rotation (a rotation rolled back, or a replica of the old configuration)'

// What the memory of the start check says of the key of a command. Only CURRENT lets a command write while a previous key is held.
export const RememberedKeyStates = {
  // The current key is the one the processes of the platform remembered
  CURRENT: 'current',
  // The previous key is the remembered one: no process has started with the new key yet, or the current key of the command is mistyped
  PREVIOUS: 'previous',
  // Neither of the two
  OTHER: 'other',
  // Nothing under the key: another QUEUE_PREFIX or database name, an emptied Redis, or no process has ever started
  NONE: 'none',
  // The memory could not be read
  UNREACHABLE: 'unreachable'
} as const
export type RememberedKeyState = (typeof RememberedKeyStates)[keyof typeof RememberedKeyStates]

// Stricter than the start check on purpose: a mistyped current key beside the real one as previous reads there as a rotation, and a command
// would seal the data under a key nobody else holds. It only reads.
export async function rememberedKeyState(
  cipher: CredentialCipher,
  read: (key: string) => Promise<string | null>,
  redisKey: string
): Promise<Exclude<RememberedKeyState, typeof RememberedKeyStates.UNREACHABLE>> {
  const print = [CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT] as const
  const remembered = await read(redisKey)
  if (remembered === null) return RememberedKeyStates.NONE
  if (remembered === cipher.fingerprint(...print)) return RememberedKeyStates.CURRENT
  return remembered === cipher.previousFingerprint(...print)
    ? RememberedKeyStates.PREVIOUS
    : RememberedKeyStates.OTHER
}
