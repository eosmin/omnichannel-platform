import { Global, Module } from '@nestjs/common'
import { TerminusModule } from '@nestjs/terminus'

import {
  CREDENTIALS_KEY_CHECK_REDIS_KEY,
  DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY
} from '@platform/core/crypto'

import { CryptoPlatformModule } from '../crypto-platform.module'

import { CredentialsKeyIndicator } from './credentials-key.indicator'

// The start check of the key of the credentials, for the services that hold sealed credentials (the api and the worker). Global so that the shared
// HealthController, built in HttpPlatformModule, finds the indicator and adds it to the readiness (a service without it has no such check)
@Global()
@Module({
  imports: [TerminusModule, CryptoPlatformModule],
  providers: [
    { provide: CREDENTIALS_KEY_CHECK_REDIS_KEY, useValue: DEFAULT_CREDENTIALS_KEY_CHECK_REDIS_KEY },
    CredentialsKeyIndicator
  ],
  exports: [CredentialsKeyIndicator]
})
export class CredentialsKeyCheckModule {}
