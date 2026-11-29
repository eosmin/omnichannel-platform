import { Module } from '@nestjs/common'

import { env } from '@platform/core/config/env'
import { CredentialCipher, parseEncryptionKey } from '@platform/core/crypto'
import { SEALED_BINDING_SWEEP_ENABLED } from '@platform/core/domain'

// The cipher of the credentials of the channels, keyed from the validated env
@Module({
  providers: [
    {
      provide: CredentialCipher,
      useFactory: () =>
        new CredentialCipher(
          parseEncryptionKey(env.CREDENTIALS_ENCRYPTION_KEY),
          env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS === undefined
            ? undefined
            : parseEncryptionKey(env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS)
        )
    },
    {
      // Off by default: binding what is stored makes it unreadable to a worker of the build before (Step 7.3-S18)
      provide: SEALED_BINDING_SWEEP_ENABLED,
      useFactory: (): boolean => env.SEALED_BINDING_SWEEP_ENABLED
    }
  ],
  exports: [CredentialCipher, SEALED_BINDING_SWEEP_ENABLED]
})
export class CryptoPlatformModule {}
