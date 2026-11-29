import { CacheKeys } from '@platform/core/cache'
import {
  FiscalLoginRefusal,
  type FiscalEnvironment,
  type LoginRefusalMemory
} from '@platform/core/domain'

// What the memory needs of a Redis client (the specs give a fake)
export interface LoginRefusalStore {
  set(key: string, value: string, mode: 'PX', ttlMs: number): Promise<unknown>
  exists(key: string): Promise<number>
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

  private keyOf(environment: FiscalEnvironment, user: string, password: string): string {
    // The length of each part goes first, so that two different (user, password) pairs never write the same text
    const text = [environment, user, password].map(part => `${part.length}:${part}`).join('|')
    return CacheKeys.fiscal.loginRefused(
      this.prefix,
      this.cipher.fingerprint(FiscalLoginRefusal.FINGERPRINT_LABEL, text)
    )
  }

  async isRefused(
    environment: FiscalEnvironment,
    user: string,
    password: string
  ): Promise<boolean> {
    return (await this.redis.exists(this.keyOf(environment, user, password))) > 0
  }

  async refuse(
    environment: FiscalEnvironment,
    user: string,
    password: string,
    ttlMs: number
  ): Promise<void> {
    await this.redis.set(this.keyOf(environment, user, password), '1', 'PX', ttlMs)
  }
}
