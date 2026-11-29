import { Logger, Module } from '@nestjs/common'

import { env } from '@platform/core/config/env'
import { CredentialCipher, parseEncryptionKey } from '@platform/core/crypto'
import { SEALED_BINDING_ENABLED, SEALED_BINDING_RENAMED_WARNING } from '@platform/core/domain'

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
            : parseEncryptionKey(env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS),
          // Off by default: the columns bound by the switch are written as before (Step 7.3-S18)
          { bindStored: env.SEALED_BINDING_ENABLED }
        )
    },
    {
      // The same switch for the sweep of what is stored (the worker)
      provide: SEALED_BINDING_ENABLED,
      useFactory: (): boolean => {
        // The old name is ignored: say so, once at start, because setting it to true would look like binding
        if (env.SEALED_BINDING_SWEEP_ENABLED !== undefined) {
          new Logger(CryptoPlatformModule.name).warn(SEALED_BINDING_RENAMED_WARNING)
        }
        return env.SEALED_BINDING_ENABLED
      }
    }
  ],
  exports: [CredentialCipher, SEALED_BINDING_ENABLED]
})
export class CryptoPlatformModule {}
