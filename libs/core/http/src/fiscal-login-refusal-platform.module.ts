import { Module } from '@nestjs/common'

import { env } from '@platform/core/config/env'
import { CredentialCipher } from '@platform/core/crypto'
import { type LoginRefusalMemory } from '@platform/core/domain'
import { queuePrefixFor } from '@platform/core/queues-module'
import { REDIS_CLIENT } from '@platform/core/redis'

import { CryptoPlatformModule } from './crypto-platform.module'
import { RedisLoginRefusals, type LoginRefusalStore } from './redis-login-refusals'

export const FISCAL_LOGIN_REFUSALS = Symbol('FISCAL_LOGIN_REFUSALS')

// The refused logins of the fiscal providers, shared by every process of the deployment through Redis (the api and each worker): the authority
// counts the wrong logins of all of them together. A library outside libs/core may not read the env or open Redis, so the fiscal runtime asks
// for this token.
@Module({
  imports: [CryptoPlatformModule],
  providers: [
    {
      provide: FISCAL_LOGIN_REFUSALS,
      inject: [CredentialCipher, REDIS_CLIENT],
      useFactory: (cipher: CredentialCipher, redis: LoginRefusalStore): LoginRefusalMemory =>
        // Under the prefix of the environment (the one of the queues): two environments that share a Redis never see each other's refusals
        new RedisLoginRefusals(cipher, redis, queuePrefixFor(env.DATABASE_URL, env.QUEUE_PREFIX))
    }
  ],
  exports: [FISCAL_LOGIN_REFUSALS]
})
export class FiscalLoginRefusalPlatformModule {}
