import { randomUUID } from 'node:crypto'

import { Redis } from 'ioredis'

import { COMPARE_AND_DELETE_SCRIPT } from './compare-and-delete'
import { REDIS_URL } from './testing/test-env'

describe('COMPARE_AND_DELETE_SCRIPT (against a real Redis)', () => {
  let redis: Redis
  const key = `it-compare-and-delete:${randomUUID()}`
  beforeAll(() => {
    redis = new Redis(REDIS_URL)
  })
  afterAll(async () => {
    await redis.del(key)
    await redis.quit()
  })

  it('deletes the key when it holds the value given', async () => {
    await redis.set(key, 'mine', 'PX', 10_000)
    expect(await redis.eval(COMPARE_AND_DELETE_SCRIPT, 1, key, 'mine')).toBe(1)
    expect(await redis.exists(key)).toBe(0)
  })

  it('leaves the key alone when another holder has put its own value there', async () => {
    await redis.set(key, 'theirs', 'PX', 10_000)
    expect(await redis.eval(COMPARE_AND_DELETE_SCRIPT, 1, key, 'mine')).toBe(0)
    expect(await redis.get(key)).toBe('theirs')
  })

  it('does nothing for a key that is not there', async () => {
    await redis.del(key)
    expect(await redis.eval(COMPARE_AND_DELETE_SCRIPT, 1, key, 'mine')).toBe(0)
  })
})
