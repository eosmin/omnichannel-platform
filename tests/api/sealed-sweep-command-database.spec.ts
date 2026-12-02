import { randomBytes } from 'node:crypto'

import Redis from 'ioredis'

import {
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_TEXT,
  CredentialCipher,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY
} from '@platform/core/crypto'
import { connectionUrls } from '@platform/core/database-testing'

import { REDIS_URL } from '../../libs/core/redis/src/testing/test-env'
import { runSealedSweepCommand } from '../helpers/sealed-sweep-command'

describe('The command of the sealed sweep, with the switch on', () => {
  const key = randomBytes(32)
  const prefix = `sweep-command-${randomBytes(4).toString('hex')}`
  const memory = `${prefix}:${DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY}`
  const redis = new Redis(REDIS_URL)
  const another = new URL(connectionUrls().owner)
  another.pathname = '/postgres'
  const environment = {
    APP_ROLE: 'worker',
    SEALED_BINDING_ENABLED: 'true',
    DIRECT_DATABASE_URL: another.toString(),
    QUEUE_PREFIX: prefix,
    CREDENTIALS_ENCRYPTION_KEY: key.toString('hex'),
    CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: randomBytes(32).toString('hex')
  }

  afterAll(async () => {
    await redis.del(memory)
    redis.disconnect()
  })

  it('reads the memory of the key under the queue prefix of its environment, and refuses with none', async () => {
    const { code, output } = await runSealedSweepCommand(['--all', '--apply'], environment)

    expect(code).toBe(2)
    expect(output).toContain('no memory of the key')
    expect(output).not.toContain('scanned=')
  })

  it('writes nothing when DIRECT_DATABASE_URL names another database than the one it would sweep', async () => {
    await redis.set(
      memory,
      new CredentialCipher(key).fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)
    )

    const { code, output } = await runSealedSweepCommand(['--all', '--apply'], environment)

    expect(code).toBe(2)
    expect(output).toContain('is not the database')
    expect(output).toContain('Nothing was written')
    expect(output).not.toContain('scanned=')
  })
})
