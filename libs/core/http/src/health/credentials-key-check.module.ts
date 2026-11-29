import { Global, Module } from '@nestjs/common'
import { TerminusModule } from '@nestjs/terminus'

import { env } from '@platform/core/config/env'
import {
  CREDENTIALS_KEY_CHECK_REDIS_KEY,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY
} from '@platform/core/crypto'
import { queuePrefixFor } from '@platform/core/queues-module'

import { CryptoPlatformModule } from '../crypto-platform.module'

import { CredentialsKeyIndicator } from './credentials-key.indicator'

// The start check of the key of the credentials, for the services that hold sealed credentials (the api and the worker). Global so that the shared
// HealthController, built in HttpPlatformModule, finds the indicator and adds it to the readiness (a service without it has no such check)
@Global()
@Module({
  imports: [TerminusModule, CryptoPlatformModule],
  providers: [
    {
      // Under the prefix of the environment (the one of the queues: from the name of the database, or QUEUE_PREFIX), so that two environments that
      // share a Redis do not see each other's key as a wrong one
      provide: CREDENTIALS_KEY_CHECK_REDIS_KEY,
      useFactory: (): string =>
        `${queuePrefixFor(env.DATABASE_URL, env.QUEUE_PREFIX)}:${DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY}`
    },
    CredentialsKeyIndicator
  ],
  exports: [CredentialsKeyIndicator]
})
export class CredentialsKeyCheckModule {}
