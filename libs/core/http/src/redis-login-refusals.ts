import { CacheKeys } from '@platform/core/cache'
import {
  FiscalLoginRefusal,
  type FiscalEnvironment,
  type LoginRefusalMemory
} from '@platform/core/domain'

// What the memory needs of a Redis client (the specs give a fake)
export interface LoginRefusalStore {
  set(key: string, value: string, mode: 'PX', ttlMs: number, nx?: 'NX'): Promise<unknown>
  pttl(key: string): Promise<number>
  del(key: string): Promise<number>
}

// What this needs of the cipher of the credentials: a keyed fingerprint
export interface LoginRefusalFingerprinter {
  fingerprint(label: string, text: string): string
}

// The refused logins of the authority in Redis. The key holds a fingerprint (HMAC-SHA256 under a key derived from the key of the credentials,
// with a label of its own), never the password nor a plain hash of it: a copy of Redis lets nobody test guesses of a password offline without that
// key. A rotation of the key of the credentials changes every fingerprint, which costs one more login of a refused password per process (the
// local memory still holds).
export class RedisLoginRefusals implements LoginRefusalMemory {
  constructor(
    private readonly cipher: LoginRefusalFingerprinter,
    private readonly redis: LoginRefusalStore,
    private readonly prefix: string
  ) {}

  private fingerprintOf(environment: FiscalEnvironment, user: string, password: string): string {
    // The length of each part goes first, so that two different (user, password) pairs never write the same text
    const text = [environment, user, password].map(part => `${part.length}:${part}`).join('|')
    return this.cipher.fingerprint(FiscalLoginRefusal.FINGERPRINT_LABEL, text)
  }

  private refusedKey(environment: FiscalEnvironment, user: string, password: string): string {
    return CacheKeys.fiscal.loginRefused(
      this.prefix,
      this.fingerprintOf(environment, user, password)
    )
  }

  private turnKey(environment: FiscalEnvironment, user: string, password: string): string {
    return CacheKeys.fiscal.loginTurn(this.prefix, this.fingerprintOf(environment, user, password))
  }

  async refusedFor(
    environment: FiscalEnvironment,
    user: string,
    password: string
  ): Promise<number> {
    // -2: no key; -1: a key with no end, which this never writes: neither is a refusal to honor
    const left = await this.redis.pttl(this.refusedKey(environment, user, password))
    return left > 0 ? left : 0
  }

  async refuse(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<void> {
    await this.redis.set(this.refusedKey(environment, user, password), '1', 'PX', ttlMs)
  }

  async takeTurn(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<boolean> {
    return (
      (await this.redis.set(this.turnKey(environment, user, password), '1', 'PX', ttlMs, 'NX')) ===
      'OK'
    )
  }

  async endTurn(environment: FiscalEnvironment, user: string, password: string): Promise<void> {
    await this.redis.del(this.turnKey(environment, user, password))
  }
}
