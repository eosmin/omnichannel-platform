import { randomUUID } from 'node:crypto'

import { Logger } from '@nestjs/common'

import { CacheKeys } from '@platform/core/cache'
import {
  FiscalLoginRefusal,
  type FiscalEnvironment,
  type LoginRefusalMemory
} from '@platform/core/domain'
import { COMPARE_AND_DELETE_SCRIPT } from '@platform/core/redis'

// What the memory needs of a Redis client (the specs give a fake)
export interface LoginRefusalStore {
  set(key: string, value: string, mode: 'PX', ttlMs: number, nx?: 'NX'): Promise<unknown>
  pttl(key: string): Promise<number>
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>
}

// A Redis that fails is said once in this time (a warning with the operation and the kind of error: never the user, the password nor a fingerprint)
const FAULT_LOG_WINDOW_MS = 60_000

// What this needs of the cipher of the credentials: a keyed fingerprint
export interface LoginRefusalFingerprinter {
  fingerprint(label: string, text: string): string
  // What the previous key gives while a rotation of the key of the credentials is on (undefined otherwise)
  previousFingerprint(label: string, text: string): string | undefined
}

// The refused logins of the authority in Redis. The key holds a fingerprint (HMAC-SHA256 under a key derived from the key of the credentials,
// with a label of its own), never the password nor a plain hash of it: a copy of Redis lets nobody test guesses of a password offline without that
// key. A rotation of the key of the credentials changes every fingerprint, which costs one more login of a refused password per process (the
// local memory still holds).
export class RedisLoginRefusals implements LoginRefusalMemory {
  private readonly logger = new Logger(RedisLoginRefusals.name)
  private lastFaultAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly cipher: LoginRefusalFingerprinter,
    private readonly redis: LoginRefusalStore,
    private readonly prefix: string,
    private readonly now: () => number = Date.now
  ) {}

  private textOf(environment: FiscalEnvironment, user: string, password: string): string {
    // The length of each part goes first, so that two different (user, password) pairs never write the same text
    return [environment, user, password].map(part => `${part.length}:${part}`).join('|')
  }

  private refusedKey(environment: FiscalEnvironment, user: string, password: string): string {
    return CacheKeys.fiscal.loginRefused(
      this.prefix,
      this.cipher.fingerprint(
        FiscalLoginRefusal.FINGERPRINT_LABEL,
        this.textOf(environment, user, password)
      )
    )
  }

  // The key a refusal written before a rotation of the key of the credentials sits under (none when no rotation is on)
  private previousRefusedKey(
    environment: FiscalEnvironment,
    user: string,
    password: string
  ): string | undefined {
    const fingerprint = this.cipher.previousFingerprint(
      FiscalLoginRefusal.FINGERPRINT_LABEL,
      this.textOf(environment, user, password)
    )
    return fingerprint === undefined
      ? undefined
      : CacheKeys.fiscal.loginRefused(this.prefix, fingerprint)
  }

  private turnKey(environment: FiscalEnvironment, user: string, password: string): string {
    return CacheKeys.fiscal.loginTurn(
      this.prefix,
      this.cipher.fingerprint(
        FiscalLoginRefusal.FINGERPRINT_LABEL,
        this.textOf(environment, user, password)
      )
    )
  }

  // The caller goes on without the shared memory when Redis fails, so the failure would pass in silence: it is said, once in a while, with nothing of
  // the login in it
  private async guarded<T>(operation: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      const at = this.now()
      if (at - this.lastFaultAt >= FAULT_LOG_WINDOW_MS) {
        this.lastFaultAt = at
        this.logger.warn(
          { operation, errorName: error instanceof Error ? error.name : 'unknown' },
          'the shared memory of refused logins is not available'
        )
      }
      throw error
    }
  }

  async refusedFor(
    environment: FiscalEnvironment,
    user: string,
    password: string
  ): Promise<number> {
    return this.guarded('refused_for', async () => {
      const previous = this.previousRefusedKey(environment, user, password)
      const keys = [
        this.refusedKey(environment, user, password),
        ...(previous === undefined ? [] : [previous])
      ]
      const lefts = await Promise.all(keys.map(key => this.redis.pttl(key)))
      // -2: no key; -1: a key with no end, which this never writes: neither is a refusal to honor. The longest of the two keys counts: a refusal
      // written under the previous key is still the authority's verdict on this password.
      return Math.max(0, ...lefts)
    })
  }

  async refuse(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<void> {
    await this.guarded('refuse', () =>
      this.redis.set(this.refusedKey(environment, user, password), '1', 'PX', ttlMs)
    )
  }

  async takeTurn(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<string | null> {
    const token = randomUUID()
    const reply = await this.guarded('take_turn', () =>
      this.redis.set(this.turnKey(environment, user, password), token, 'PX', ttlMs, 'NX')
    )
    return reply === 'OK' ? token : null
  }

  async endTurn(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    token: string
  ): Promise<void> {
    await this.guarded('end_turn', () =>
      this.redis.eval(
        COMPARE_AND_DELETE_SCRIPT,
        1,
        this.turnKey(environment, user, password),
        token
      )
    )
  }
}
