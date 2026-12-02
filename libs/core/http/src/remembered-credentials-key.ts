import Redis from 'ioredis'

import { env } from '@platform/core/config/env'
import {
  type CredentialCipher,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY,
  type RememberedKeyState,
  RememberedKeyStates,
  rememberedKeyState
} from '@platform/core/crypto'
import { queuePrefixFor } from '@platform/core/queues-module'

const TIMEOUT_MS = 5000

// `rememberedKeyState` against a Redis, for a one-off command: one connection for one GET, closed before it answers, with a short limit so that a
// Redis that does not answer cannot hang the command. It writes nothing and creates no queue.
export async function readRememberedKeyState(
  cipher: CredentialCipher,
  redisUrl: string,
  redisKey: string
): Promise<RememberedKeyState> {
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: TIMEOUT_MS,
    commandTimeout: TIMEOUT_MS,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null
  })
  // The failure reaches this function by the call that rejects: without a listener ioredis prints it, with the address
  redis.on('error', () => undefined)
  try {
    await redis.connect()
    return await rememberedKeyState(cipher, name => redis.get(name), redisKey)
  } catch {
    return RememberedKeyStates.UNREACHABLE
  } finally {
    redis.disconnect()
  }
}

// The same for the environment of the command: the Redis and the prefix of the api and the worker (`QUEUE_PREFIX`, or the name of the database)
export function readDeployedKeyState(cipher: CredentialCipher): Promise<RememberedKeyState> {
  return readRememberedKeyState(
    cipher,
    env.REDIS_URL,
    `${queuePrefixFor(env.DATABASE_URL, env.QUEUE_PREFIX)}:${DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY}`
  )
}
