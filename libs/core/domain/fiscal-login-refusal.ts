import type { FiscalEnvironment } from './fiscal-constants'

// What the processes of a deployment remember together about a login the authority of a provider refused. An authority that locks a user after a
// few wrong logins counts every process's attempt, so a refusal one process met must stop the others too. The memory never holds the password
// nor a plain hash of it: the adapter keeps a keyed fingerprint (HMAC under a key derived from the key of the credentials).
export interface LoginRefusalMemory {
  // The milliseconds that are left of the memory of a refusal some process of the deployment saw for this login (0: none, or it ended). May reject
  // (the store is down): the caller then goes on with its own memory only.
  refusedFor(environment: FiscalEnvironment, user: string, password: string): Promise<number>
  // Remembers a refusal for `ttlMs`. May reject; the caller never retries the login because of it.
  refuse(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<void>
  // One process at a time sends a login of the same credentials: the authority counts every wrong one, and the refusal is known only after the
  // answer. The token of the turn when this process got it (it ends by itself after `ttlMs` if the process dies); null when another holds it.
  // May reject.
  takeTurn(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<string | null>
  // Gives the turn back, only if it is still the one of this token: a call that outlived its turn must not free the turn of another process.
  // May reject (the turn then ends by itself).
  endTurn(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    token: string
  ): Promise<void>
}

export const FiscalLoginRefusal = {
  // The label of the key derived for the fingerprint (one label per use: two uses never share a key)
  FINGERPRINT_LABEL: 'fiscal-login-refusal'
} as const
