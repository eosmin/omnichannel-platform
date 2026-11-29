import type { FiscalEnvironment } from './fiscal-constants'

// What the processes of a deployment remember together about a login the authority of a provider refused. An authority that locks a user after a
// few wrong logins counts every process's attempt, so a refusal one process met must stop the others too. The memory never holds the password
// nor a plain hash of it: the adapter keeps a keyed fingerprint (HMAC under a key derived from the key of the credentials).
export interface LoginRefusalMemory {
  // True when some process of the deployment saw the authority refuse this login and the memory of the refusal has not ended. May reject (the
  // store is down): the caller then goes on with its own memory only.
  isRefused(environment: FiscalEnvironment, user: string, password: string): Promise<boolean>
  // Remembers a refusal for `ttlMs`. May reject; the caller never retries the login because of it.
  refuse(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<void>
}

export const FiscalLoginRefusal = {
  // The label of the key derived for the fingerprint (one label per use: two uses never share a key)
  FINGERPRINT_LABEL: 'fiscal-login-refusal'
} as const
