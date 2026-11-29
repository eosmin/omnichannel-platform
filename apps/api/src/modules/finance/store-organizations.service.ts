import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { PrismaService } from '@platform/core/database'
import { errorName } from '@platform/core/errors'

// The organization a store belongs to, for the listeners of the books that only queue a job (Step 7.1, RLS phase 6). Read with no tenant context
// on purpose: `stores` has no row policy (`neverPolicy` in scripts/rls-exceptions.ts: the guards read it before any context exists), and
// EventContext itself reads it the same way to open the context of the organization. The read lives in this class so that the handlers that use it
// name no table (listeners-event-context.spec.ts), and tests/api/finance-posting-listener-context.spec.ts proves each handler under row security.
@Injectable()
export class StoreOrganizations {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(StoreOrganizations.name)
  }

  // null when the store is gone or the read failed (said in the log, with no data of the store but its id): the caller does nothing, and the
  // sweep of the books finds the source later
  async organizationOf(storeId: string): Promise<string | null> {
    try {
      const store = await this.prisma.client.store.findUnique({
        where: { id: storeId },
        select: { organizationId: true }
      })
      return store?.organizationId ?? null
    } catch (error) {
      this.logger.error(
        { storeId, errorName: errorName(error) },
        'the organization of a store could not be read'
      )
      return null
    }
  }
}
