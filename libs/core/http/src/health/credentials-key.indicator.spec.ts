import { randomBytes } from 'node:crypto'

import type { HealthIndicatorService } from '@nestjs/terminus'
import type { Gauge } from '@prometheus-io/client'
import type { Redis } from 'ioredis'

import {
  CredentialCipher,
  CredentialsKeyVerdicts,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY
} from '@platform/core/crypto'

import { CredentialsKeyIndicator } from './credentials-key.indicator'

// The start check of the key of the credentials, with a Redis of memory (the one of the platform is tested in tests/api/credentials-key-check.spec.ts)
function build(cipher: CredentialCipher, store: Map<string, string> = new Map()) {
  const redis = {
    get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: jest.fn((key: string, value: string, mode?: string) => {
      if (mode === 'NX' && store.has(key)) return Promise.resolve(null)
      store.set(key, value)
      return Promise.resolve('OK')
    })
  }
  const gauge = { set: jest.fn() }
  const indicators = {
    check: (key: string) => ({
      up: (data?: object) => ({ [key]: { status: 'up', ...data } }),
      down: (data?: object) => ({ [key]: { status: 'down', ...data } })
    })
  }
  const indicator = new CredentialsKeyIndicator(
    cipher,
    redis as unknown as Redis,
    indicators as unknown as HealthIndicatorService,
    gauge as unknown as Gauge<string>
  )
  return { indicator, redis, gauge, store }
}

const KEY_A = randomBytes(32)
const KEY_B = randomBytes(32)
const REMEMBERED = DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY

type Log = 'log' | 'warn' | 'error'
const logOf = (indicator: CredentialsKeyIndicator, level: Log) =>
  jest.spyOn((indicator as unknown as { logger: Record<Log, (m: string) => void> }).logger, level)

describe('CredentialsKeyIndicator', () => {
  it('remembers the key the first time, with NX so that replicas that start together agree, and is ready', async () => {
    const { indicator, redis, gauge, store } = build(new CredentialCipher(KEY_A))
    await expect(indicator.check()).resolves.toBe(CredentialsKeyVerdicts.FIRST_SEEN)
    expect(redis.set).toHaveBeenCalledWith(REMEMBERED, expect.any(String), 'NX')
    expect(store.get(REMEMBERED)).toMatch(/^[0-9a-f]{64}$/)
    expect(gauge.set).toHaveBeenLastCalledWith(1)
    expect(await indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
  })

  it('is satisfied with the same key at the next start and writes nothing', async () => {
    const first = build(new CredentialCipher(KEY_A))
    await first.indicator.check()
    const next = build(new CredentialCipher(KEY_A), first.store)
    await expect(next.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.SAME)
    expect(next.redis.set).not.toHaveBeenCalled()
    expect(await next.indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
  })

  it('turns the readiness red, sets the gauge to zero, logs once and does not touch what is remembered, when the key is another one', async () => {
    const first = build(new CredentialCipher(KEY_A))
    await first.indicator.check()
    const remembered = first.store.get(REMEMBERED)
    const wrong = build(new CredentialCipher(KEY_B), first.store)
    const error = jest.spyOn(
      (wrong.indicator as unknown as { logger: { error: (m: string) => void } }).logger,
      'error'
    )

    await expect(wrong.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.MISMATCH)

    expect(wrong.gauge.set).toHaveBeenLastCalledWith(0)
    expect(await wrong.indicator.isHealthy('k')).toEqual({
      k: { status: 'down' }
    })
    expect(wrong.redis.set).not.toHaveBeenCalled()
    expect(first.store.get(REMEMBERED)).toBe(remembered)
    expect(error).toHaveBeenCalledTimes(1)
    // The log carries nothing of the key or of the fingerprint
    expect(JSON.stringify(error.mock.calls)).not.toContain(remembered ?? 'x')
    expect(JSON.stringify(error.mock.calls)).not.toContain(KEY_B.toString('hex'))
  })

  it('is not stopped by a rotation: the new key with the old one as the previous is accepted, and the new key is remembered', async () => {
    const before = build(new CredentialCipher(KEY_A))
    await before.indicator.check()
    const rotating = build(new CredentialCipher(KEY_B, KEY_A), before.store)

    const rotatedLog = logOf(rotating.indicator, 'log')
    await expect(rotating.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.ROTATED)
    expect(rotatedLog).toHaveBeenCalledTimes(1)
    expect(await rotating.indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
    expect(rotating.gauge.set).toHaveBeenLastCalledWith(1)

    // and once the old key is retired the new one is the one that is remembered
    const after = build(new CredentialCipher(KEY_B), before.store)
    await expect(after.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.SAME)
    // the old one alone is the key from before the rotation (a rotation rolled back), and a third key is a wrong one
    const old = build(new CredentialCipher(KEY_A), before.store)
    await expect(old.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.ROLLED_BACK)
    const third = build(new CredentialCipher(randomBytes(32)), before.store)
    await expect(third.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.MISMATCH)
  })

  it('says nothing of the key when Redis cannot be read: the readiness stays as Redis has it and the gauge says it is fine', async () => {
    const { indicator, redis, gauge } = build(new CredentialCipher(KEY_A))
    redis.get.mockRejectedValueOnce(new Error('redis down'))
    const unverifiedLog = logOf(indicator, 'warn')
    await expect(indicator.check()).resolves.toBe(CredentialsKeyVerdicts.UNVERIFIED)
    expect(unverifiedLog).toHaveBeenCalledTimes(1)
    // and says nothing of the error of Redis
    expect(JSON.stringify(unverifiedLog.mock.calls)).not.toContain('redis down')
    expect(await indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
    expect(gauge.set).toHaveBeenLastCalledWith(1)
  })

  it('keeps the key from before a rotation, so that a rotation rolled back is not shut out of the traffic', async () => {
    const before = build(new CredentialCipher(KEY_A))
    await before.indicator.check()
    await build(new CredentialCipher(KEY_B, KEY_A), before.store).indicator.check()
    // the old configuration (the old key alone) starts again
    const rolledBack = build(new CredentialCipher(KEY_A), before.store)
    const rolledBackLog = logOf(rolledBack.indicator, 'warn')
    await expect(rolledBack.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.ROLLED_BACK)
    expect(rolledBackLog).toHaveBeenCalledTimes(1)
    expect(await rolledBack.indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
    expect(rolledBack.gauge.set).toHaveBeenLastCalledWith(1)
    // while a third key is a wrong one
    const wrong = build(new CredentialCipher(randomBytes(32)), before.store)
    await expect(wrong.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.MISMATCH)
  })

  it('does not take the memory for empty when another replica wrote it first: the loser of the NX reads again and decides', async () => {
    const store = new Map<string, string>()
    const loser = build(new CredentialCipher(KEY_B), store)
    // The other replica (key A) writes between the read and the write of this one
    loser.redis.get.mockImplementationOnce(() => {
      store.set(REMEMBERED, 'a'.repeat(64))
      return Promise.resolve(null)
    })
    await expect(loser.indicator.check()).resolves.toBe(CredentialsKeyVerdicts.MISMATCH)
    expect(await loser.indicator.isHealthy('k')).toEqual({
      k: { status: 'down' }
    })
  })

  it('tries the check again when the readiness is asked after a start whose memory could not be read, and sees a wrong key then', async () => {
    jest.useFakeTimers()
    try {
      const first = build(new CredentialCipher(KEY_A))
      await first.indicator.check()
      const late = build(new CredentialCipher(KEY_B), first.store)
      late.redis.get.mockRejectedValueOnce(new Error('redis slow'))
      await late.indicator.check()
      expect(await late.indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
      // not asked again at once
      const reads = late.redis.get.mock.calls.length
      expect(await late.indicator.isHealthy('k')).toEqual({ k: { status: 'up' } })
      expect(late.redis.get.mock.calls.length).toBe(reads)
      jest.advanceTimersByTime(11_000)
      expect(await late.indicator.isHealthy('k')).toEqual({
        k: { status: 'down' }
      })
    } finally {
      jest.useRealTimers()
    }
  })
})
