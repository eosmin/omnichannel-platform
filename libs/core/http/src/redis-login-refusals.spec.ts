import { createHmac } from 'node:crypto'

import { Logger } from '@nestjs/common'

import { FiscalEnvironment, FiscalLoginRefusal } from '@platform/core/domain'

import { RedisLoginRefusals } from './redis-login-refusals'

// A fake of the cipher (a keyed fingerprint) and of Redis: the memory never needs the real ones, and the spec never reads the env
const cipherOf = (key: string, previousKey?: string) => ({
  fingerprint: (label: string, text: string): string =>
    createHmac('sha256', `${key}:${label}`).update(text).digest('hex'),
  previousFingerprint: (label: string, text: string): string | undefined =>
    previousKey === undefined
      ? undefined
      : createHmac('sha256', `${previousKey}:${label}`).update(text).digest('hex')
})
const cipher = cipherOf('key')
const fakeRedis = () => {
  const store = new Map<string, { value: string; ttlMs: number }>()
  return {
    store,
    set: (key: string, value: string, _mode: 'PX', ttlMs: number, nx?: 'NX') => {
      if (nx === 'NX' && store.has(key)) return Promise.resolve(null)
      store.set(key, { value, ttlMs })
      return Promise.resolve('OK')
    },
    pttl: (key: string) => Promise.resolve(store.get(key)?.ttlMs ?? -2),
    // the one script the memory runs: compare the value of the key with the token and delete it only if they are the same
    eval: (_script: string, _numKeys: number, key: string, token: string) => {
      if (store.get(key)?.value !== token) return Promise.resolve(0)
      store.delete(key)
      return Promise.resolve(1)
    }
  }
}
const PREFIX = 'env-a'
const NIT = '06141234567890'
const PASSWORD = 'not-a-real-password'

describe('RedisLoginRefusals', () => {
  it('remembers a refusal for the time it is given, and finds it', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(0)
    await memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 900_000)
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(900_000)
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
    expect(await memory.refusedFor(FiscalEnvironment.PRODUCTION, NIT, PASSWORD)).toBe(0)
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, '0614', PASSWORD)).toBe(0)
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, 'other')).toBe(0)
  })

  it('does not mix two pairs whose parts join into the same text', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    await memory.refuse(FiscalEnvironment.SANDBOX, 'ab', 'c', 1000)
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, 'a', 'bc')).toBe(0)
  })

  it('lets the failure of Redis reach the caller, which goes on without it', async () => {
    const memory = new RedisLoginRefusals(
      cipher,
      {
        set: () => Promise.reject(new Error('down')),
        pttl: () => Promise.reject(new Error('down')),
        eval: () => Promise.reject(new Error('down'))
      },
      PREFIX
    )
    await expect(memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).rejects.toThrow(
      'down'
    )
    await expect(memory.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 1)).rejects.toThrow('down')
  })

  it('gives the turn to one process at a time, under a key apart from the refusal, and takes it back only with its token', async () => {
    const redis = fakeRedis()
    const memory = new RedisLoginRefusals(cipher, redis, PREFIX)
    const token = await memory.takeTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 2000)
    expect(token).not.toBeNull()
    expect(await memory.takeTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 2000)).toBeNull()
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(0)
    const [key] = [...redis.store.keys()]
    expect(key?.startsWith(`${PREFIX}:fiscal:login-turn:`)).toBe(true)
    expect(key).not.toContain(PASSWORD)
    // a call that outlived its turn holds a token that is no longer the one of the key: it must not free the turn of another process
    await memory.endTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 'a-stale-token')
    expect(await memory.takeTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 2000)).toBeNull()
    await memory.endTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, token as string)
    expect(await memory.takeTurn(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 2000)).not.toBeNull()
  })

  it('finds a refusal written under the previous key while a rotation of the key is on, and writes only under the current one', async () => {
    const redis = fakeRedis()
    const before = new RedisLoginRefusals(cipherOf('old'), redis, PREFIX)
    await before.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 5000)
    const rotating = new RedisLoginRefusals(cipherOf('new', 'old'), redis, PREFIX)
    expect(await rotating.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(5000)
    const after = new RedisLoginRefusals(cipherOf('new'), redis, PREFIX)
    expect(await after.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(0)
    await rotating.refuse(FiscalEnvironment.SANDBOX, NIT, PASSWORD, 7000)
    expect(await after.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(7000)
  })

  it('says a failure of Redis once in a while, with nothing of the login in it, and still lets it reach the caller', async () => {
    let now = 1_000_000
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const memory = new RedisLoginRefusals(
      cipher,
      { ...fakeRedis(), pttl: () => Promise.reject(new Error(`down ${PASSWORD}`)) },
      PREFIX,
      () => now
    )
    await expect(memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).rejects.toThrow()
    await expect(memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).rejects.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    now += 61_000
    await expect(memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).rejects.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain(PASSWORD)
    expect(logged).not.toContain(NIT)
    warn.mockRestore()
  })

  it('treats a refusal without an end time as no refusal', async () => {
    const memory = new RedisLoginRefusals(
      cipher,
      { ...fakeRedis(), pttl: () => Promise.resolve(-1) },
      PREFIX
    )
    expect(await memory.refusedFor(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toBe(0)
  })
})
