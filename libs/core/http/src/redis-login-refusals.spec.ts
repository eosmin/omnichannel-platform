import { createHmac } from 'node:crypto'

import { FiscalEnvironment, FiscalLoginRefusal } from '@platform/core/domain'

import { RedisLoginRefusals } from './redis-login-refusals'

// A fake of the cipher (a keyed fingerprint) and of Redis: the memory never needs the real ones, and the spec never reads the env
const cipher = {
  fingerprint: (label: string, text: string): string =>
    createHmac('sha256', `key:${label}`).update(text).digest('hex')
}
const fakeRedis = () => {
  const store = new Map<string, { value: string; ttlMs: number }>()
  return {
    store,
    set: (key: string, value: string, _mode: 'PX', ttlMs: number) => {
      store.set(key, { value, ttlMs })
      return Promise.resolve('OK')
    },
    exists: (key: string) => Promise.resolve(store.has(key) ? 1 : 0)
  }
}
const PREFIX = 'env-a'
const NIT = '06141234567890'
const PASSWORD = 'not-a-real-password'

describe('RedisLoginRefusals', () => {
  it('remembers a refusal for the time it is given, and finds it', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    expect(await memory.isRefused(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(false)
    await memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 900_000)
    expect(await memory.isRefused(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(true)
    expect([...redis.store.values()]).toEqual([{ value: '1', ttlMs: 900_000 }])
  })

  it('never writes the password, nor a plain hash of it, in the key or the value', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    await memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 1000)
    const [key] = [...redis.store.keys()]
    expect(key?.startsWith(`${PREFIX}:fiscal:login-refused:`)).toBe(true)
    expect(key).not.toContain(PASSWORD)
    expect(key).not.toContain(NIT)
    const plainHash = (await import('node:crypto'))
      .createHash('sha256')
      .update(PASSWORD)
      .digest('hex')
    expect(key).not.toContain(plainHash.slice(0, 16))
    expect(FiscalLoginRefusal.FINGERPRINT_LABEL.length).toBeGreaterThan(0)
  })

  it('tells apart the environment, the user and the password', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    await memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 1000)
    expect(await memory.isRefused(FiscalEnvironment.PRODUCTION, NIT, PASSWORD)).toBe(false)
    expect(await memory.isRefused(FiscalEnvironment.SANDBOX, '0614', PASSWORD)).toBe(false)
    expect(await memory.isRefused(FiscalEnvironment.SANDBOX, NIT, 'other')).toBe(false)
  })

  it('does not mix two pairs whose parts join into the same text', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    await memory.refuse(FiscalEnvironment.SANDBOX, 'ab', 'c', 1000)
    expect(await memory.isRefused(FiscalEnvironment.SANDBOX, 'a', 'bc')).toBe(false)
  })

  it('lets the failure of Redis reach the caller, which goes on without it', async () => {
    const memory = new RedisLoginRefusals(
      cipher,
      {
        set: () => Promise.reject(new Error('down')),
        exists: () => Promise.reject(new Error('down'))
      },
      PREFIX
    )
    await expect(memory.isRefused(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).rejects.toThrow('down')
    await expect(memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 1)).rejects.toThrow('down')
  })
})
