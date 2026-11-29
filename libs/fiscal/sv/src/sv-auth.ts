import { createHash } from 'node:crypto'

import { type FiscalEnvironment, type LoginRefusalMemory } from '@platform/core/domain'

import { SvAnswerStates, SvAuthentication, SvEndpoints } from './sv-constants'
import { callSv, recordOf, SvTransportError, textOf, type SvFetch } from './sv-http'

// The token of the API (Manual Técnico §1.1, §4.1). The token is valid for a day in production and two in the sandbox, so it is asked for
// once and kept in memory; it is renewed before it ends. Three wrong logins lock the user of the API until a person changes the password in
// the site of the authority, so a password the authority refused is never sent again for a while (a negative memory), and the documents that
// wait for the same token share one login.

export type SvLogin =
  | { readonly kind: 'token'; readonly token: string }
  // The authority said the user or the password is wrong, or the password expired
  | { readonly kind: 'rejected' }
  // No answer, or an answer of the platform of the authority that says nothing about the credentials
  | { readonly kind: 'unavailable' }

export interface SvAuthOptions {
  readonly fetch: SvFetch
  readonly now: () => number
  readonly userAgent: string
  readonly timeoutMs: number
  readonly endpoints?: typeof SvEndpoints
  // What the other processes of the deployment saw the authority refuse (Redis in a deployment). Without it, or while it fails, only this process's
  // own memory counts: never a reason to hold a document back
  readonly refusals?: LoginRefusalMemory
  // The wait between two asks for the turn (the specs give one that does not wait)
  readonly sleep?: (ms: number) => Promise<void>
}

interface Cached {
  readonly token: string
  readonly renewAt: number
}

// The shared memory gets a short time to answer: past it the call is given up (it rejects) and the login goes on without it
function withinTime<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('the shared memory of refused logins did not answer in time'))
    }, SvAuthentication.SHARED_MEMORY_TIMEOUT_MS)
  })
  return Promise.race([call, late]).finally(() => {
    clearTimeout(timer)
  })
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

export class SvAuthenticator {
  private readonly tokens = new Map<string, Cached>()
  private readonly refused = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<SvLogin>>()

  constructor(private readonly options: SvAuthOptions) {}

  // A key that never holds the password: the environment, the user and a hash of the password (a new password is a new key)
  private keyOf(environment: FiscalEnvironment, nit: string, password: string): string {
    return `${environment}:${nit}:${createHash('sha256').update(password).digest('hex').slice(0, 16)}`
  }

  async login(environment: FiscalEnvironment, nit: string, password: string): Promise<SvLogin> {
    const key = this.keyOf(environment, nit, password)
    const now = this.options.now()
    this.prune(now)
    const cached = this.tokens.get(key)
    if (cached !== undefined && now < cached.renewAt) return { kind: 'token', token: cached.token }
    return this.ask(key, environment, nit, password)
  }

  // Asks the authority for a fresh token whatever is kept (a token in memory proves nothing about the authority answering now). A password the
  // authority refused is not sent again while its memory lasts, as with a login.
  async probe(environment: FiscalEnvironment, nit: string, password: string): Promise<SvLogin> {
    const key = this.keyOf(environment, nit, password)
    this.prune(this.options.now())
    return this.ask(key, environment, nit, password)
  }

  // The call to the authority, shared: a password it refused is not sent again while the memory of the refusal lasts, and the documents and
  // probes that wait for the same login share one call
  private ask(
    key: string,
    environment: FiscalEnvironment,
    nit: string,
    password: string
  ): Promise<SvLogin> {
    const until = this.refused.get(key)
    if (until !== undefined && this.options.now() < until) {
      return Promise.resolve({ kind: 'rejected' })
    }
    const running = this.inFlight.get(key)
    if (running !== undefined) return running
    const attempt = this.askOnce(key, environment, nit, password).finally(() => {
      this.inFlight.delete(key)
    })
    this.inFlight.set(key, attempt)
    return attempt
  }

  // A refusal another process met stops this one too, and only one process at a time sends a login of the same credentials (the refusal is known
  // after the answer, so two that ask together would each send the wrong password). When the shared memory cannot be read the login goes on (a
  // store that is down must not hold the documents back, and the memory of this process still counts)
  private async askOnce(
    key: string,
    environment: FiscalEnvironment,
    nit: string,
    password: string
  ): Promise<SvLogin> {
    const refusals = this.options.refusals
    if (refusals === undefined) return this.request(key, environment, nit, password)
    const turnMs = this.options.timeoutMs + SvAuthentication.TURN_MARGIN_MS
    const asks = Math.ceil(turnMs / SvAuthentication.TURN_POLL_MS)
    const sleep = this.options.sleep ?? defaultSleep
    let token: string | null = null
    let unknown = false
    for (let ask = 0; ask < asks; ask += 1) {
      const left = await this.refusedLeft(refusals, environment, nit, password)
      if (left > 0) return this.rejectedFor(key, left)
      const turn = await this.askTurn(refusals, environment, nit, password, turnMs)
      if (turn.kind === 'unknown') {
        unknown = true
        break
      }
      if (turn.kind === 'taken') {
        token = turn.token
        break
      }
      await sleep(SvAuthentication.TURN_POLL_MS)
    }
    // The wait ended without a turn (the one that held it never freed it): its refusal may have been written in the last moments, so it is read
    // once more before this process sends the login without a turn
    if (token === null && !unknown) {
      const left = await this.refusedLeft(refusals, environment, nit, password)
      if (left > 0) return this.rejectedFor(key, left)
    }
    try {
      return await this.request(key, environment, nit, password)
    } finally {
      if (token !== null) await this.giveTurnBack(refusals, environment, nit, password, token)
    }
  }

  // Kept here for what is left of the shared entry, no longer: if the shared memory goes down within the window this process still never sends the
  // refused password, and when the shared entry ends so does this copy
  private rejectedFor(key: string, left: number): SvLogin {
    this.refused.set(key, this.options.now() + left)
    return { kind: 'rejected' }
  }

  private async refusedLeft(
    refusals: LoginRefusalMemory,
    environment: FiscalEnvironment,
    nit: string,
    password: string
  ): Promise<number> {
    try {
      return await withinTime(refusals.refusedFor(environment, nit, password))
    } catch {
      return 0
    }
  }

  // 'unknown': the store failed, the login goes on without a turn
  private async askTurn(
    refusals: LoginRefusalMemory,
    environment: FiscalEnvironment,
    nit: string,
    password: string,
    turnMs: number
  ): Promise<{ kind: 'taken'; token: string } | { kind: 'busy' } | { kind: 'unknown' }> {
    try {
      const token = await withinTime(refusals.takeTurn(environment, nit, password, turnMs))
      return token === null ? { kind: 'busy' } : { kind: 'taken', token }
    } catch {
      return { kind: 'unknown' }
    }
  }

  private async giveTurnBack(
    refusals: LoginRefusalMemory,
    environment: FiscalEnvironment,
    nit: string,
    password: string,
    token: string
  ): Promise<void> {
    try {
      await withinTime(refusals.endTurn(environment, nit, password, token))
    } catch {
      // The turn ends by itself
    }
  }

  private async tellOthers(
    environment: FiscalEnvironment,
    nit: string,
    password: string
  ): Promise<void> {
    const refusals = this.options.refusals
    if (refusals === undefined) return
    try {
      await withinTime(
        refusals.refuse(environment, nit, password, SvAuthentication.REJECTED_MEMORY_MS)
      )
    } catch {
      // Only this process remembers: the answer is the same, and the login is never tried again because of it
    }
  }

  // The token the authority did not accept: the next call asks for another one. Only that token is dropped: a newer one that another call
  // just got stays.
  forget(environment: FiscalEnvironment, nit: string, password: string, token: string): void {
    const key = this.keyOf(environment, nit, password)
    if (this.tokens.get(key)?.token === token) this.tokens.delete(key)
  }

  // What has ended is not kept: a token past its renewal and a memory that is over
  private prune(now: number): void {
    for (const [key, cached] of this.tokens) if (now >= cached.renewAt) this.tokens.delete(key)
    for (const [key, until] of this.refused) if (now >= until) this.refused.delete(key)
  }

  private async request(
    key: string,
    environment: FiscalEnvironment,
    nit: string,
    password: string
  ): Promise<SvLogin> {
    const endpoints = (this.options.endpoints ?? SvEndpoints)[environment]
    try {
      const result = await callSv(
        this.options.fetch,
        `${endpoints.baseUrl}${endpoints.auth}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': this.options.userAgent
          },
          body: new URLSearchParams({ user: nit, pwd: password }).toString()
        },
        this.options.timeoutMs
      )
      const body = recordOf(result.json)
      const token = textOf(recordOf(body['body'])['token'])
      if (result.status === 200 && body['status'] === SvAnswerStates.OK && token !== null) {
        const lifetime = SvAuthentication.TOKEN_LIFETIME_MS[environment]
        this.tokens.set(key, {
          token,
          renewAt: this.options.now() + lifetime * SvAuthentication.RENEW_AT
        })
        return { kind: 'token', token }
      }
      // Only the answer of the authority that says the user or the password is wrong is a verdict on the credentials (an error of the
      // authentication service with HTTP 400, 401 or 403). A rate limit, a gateway, a 404, a 5xx or a body that is not the authority's own is a fault of the
      // moment: it must never start the memory that refuses a document for fifteen minutes
      if (
        body['status'] === SvAnswerStates.ERROR &&
        (result.status === 400 || result.status === 401 || result.status === 403)
      ) {
        this.refused.set(key, this.options.now() + SvAuthentication.REJECTED_MEMORY_MS)
        await this.tellOthers(environment, nit, password)
        return { kind: 'rejected' }
      }
      return { kind: 'unavailable' }
    } catch (error) {
      if (error instanceof SvTransportError) return { kind: 'unavailable' }
      throw error
    }
  }
}
