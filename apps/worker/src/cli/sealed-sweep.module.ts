import { Module } from '@nestjs/common'

import { AuditModule } from '@platform/core/audit-module'
import { CommandPlatformModule, CryptoPlatformModule } from '@platform/core/http'
import { FiscalResealService } from '@platform/fiscal/runtime'

import { CredentialsResealService } from '../credentials/credentials-reseal.service'

// What `pnpm sealed:sweep` needs of the worker and nothing else: the database (as the worker opens it), the audit trail, the cipher with its
// switch and the two re-seal services. No queue, no cron, no processor, and no Redis but one read of the memory of the key while a previous key is held: running it beside the workers changes nothing but the rows
// the services seal. The providers are declared here because the modules of the worker that own them bring the queues in.
@Module({
  imports: [CommandPlatformModule, AuditModule, CryptoPlatformModule],
  providers: [CredentialsResealService, FiscalResealService]
})
export class SealedSweepModule {}
