import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { Redis } from 'ioredis'
import supertest from 'supertest'

import { InfraRoutes } from '@platform/core/api'
import {
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_REDIS_KEY,
  credentialsKeyBeforeRedisKey,
  CREDENTIALS_KEY_CHECK_TEXT,
  CredentialCipher,
  CredentialsKeyVerdicts
} from '@platform/core/crypto'
import { CredentialsKeyIndicator } from '@platform/core/http'
import { REDIS_CLIENT } from '@platform/core/redis'

import { createTestApp } from '../helpers/app'

const UNAVAILABLE = 503
const MEMORY = `test:credentials-key-check:${randomUUID()}`

// The start check of the key of the credentials against the real Redis and the real readiness (Step 7.3): a key that is not the one the platform
// remembers takes the process out of the traffic, a rotation does not, and a restart with the right key puts it back.
describe('The start check of the key of the credentials', () => {
  let app: INestApplication
  let redis: Redis
  let indicator: CredentialsKeyIndicator
  let own = ''

  beforeAll(async () => {
    // Its own key in Redis: the memory of the other suites is not touched
    app = await createTestApp([], builder =>
      builder.overrideProvider(CREDENTIALS_KEY_CHECK_REDIS_KEY).useValue(MEMORY)
    )
    redis = app.get<Redis>(REDIS_CLIENT, { strict: false })
    indicator = app.get(CredentialsKeyIndicator, { strict: false })
    own = app
      .get(CredentialCipher, { strict: false })
      .fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)
  })
  afterAll(async () => {
    // The memory of the platform is left for the next suite to make again from its own key
    await redis.del(MEMORY, credentialsKeyBeforeRedisKey(MEMORY))
    await app.close()
  })

  // What the readiness says of the key (the other checks, the storage among them, are not the matter here)
  const keyStatus = async (): Promise<string | undefined> => {
    // A passing readiness lists the checks in `info`; a failing one names them in the error contract
    const body = (await ready()).body as {
      info?: { credentialsKey?: { status?: string } }
      error?: { metadata?: { checks?: Record<string, string> } }
    }
    return body.info?.credentialsKey?.status ?? body.error?.metadata?.checks?.['credentialsKey']
  }
  const ready = () =>
    supertest(app.getHttpServer() as Parameters<typeof supertest>[0]).get(InfraRoutes.healthReady)

  it('is ready when the platform remembers this very key, and when it remembers none (it takes this one)', async () => {
    await redis.set(MEMORY, own)
    expect(await indicator.check()).toBe(CredentialsKeyVerdicts.SAME)
    expect(await keyStatus()).toBe('up')

    await redis.del(MEMORY)
    expect(await indicator.check()).toBe(CredentialsKeyVerdicts.FIRST_SEEN)
    expect(await redis.get(MEMORY)).toBe(own)
    expect(await keyStatus()).toBe('up')
  })

  it('is NOT ready when the platform remembers another key, says which check failed, and leaves what it remembers as it was', async () => {
    const foreign = 'f'.repeat(64)
    await redis.set(MEMORY, foreign)

    expect(await indicator.check()).toBe(CredentialsKeyVerdicts.MISMATCH)

    const response = await ready()
    expect(response.status).toBe(UNAVAILABLE)
    expect(await keyStatus()).toBe('down')
    expect(JSON.stringify(response.body)).toContain('credentialsKey')
    // Nothing of the key or of the fingerprints in the answer
    expect(JSON.stringify(response.body)).not.toContain(own)
    expect(JSON.stringify(response.body)).not.toContain(foreign)
    expect(await redis.get(MEMORY)).toBe(foreign)
  })

  it('is ready again once the memory is the one of this key (the restart of a replica with the right key)', async () => {
    await redis.set(MEMORY, 'e'.repeat(64))
    expect(await indicator.check()).toBe(CredentialsKeyVerdicts.MISMATCH)
    await redis.set(MEMORY, own)
    expect(await indicator.check()).toBe(CredentialsKeyVerdicts.SAME)
    expect(await keyStatus()).toBe('up')
  })
})
