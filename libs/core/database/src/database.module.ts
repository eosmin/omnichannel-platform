import { type DynamicModule, Global, Module } from '@nestjs/common'

import { EventContext } from './event-context'
import { JobContext } from './job-context'
import { PrismaService, type PrismaServiceOptions } from './prisma.service'
import { ProcessedWebhookEventsService } from './processed-webhook-events.service'
import { JOB_LOCK_TIMEOUT_MS } from './tenant-context'
import { WorkerLists } from './worker-lists'

@Global()
@Module({})
export class DatabaseModule {
  // The options come from the validated env of the app that imports this module. PrismaService
  // connects when the app starts and disconnects when it stops (its lifecycle hooks).
  // `jobLockTimeoutMs` is how long a transaction of JobContext waits for a lock: the worker's value, or the api's own
  static forRoot(options: PrismaServiceOptions, jobLockTimeoutMs: number): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [
        { provide: PrismaService, useFactory: (): PrismaService => new PrismaService(options) },
        { provide: JOB_LOCK_TIMEOUT_MS, useValue: jobLockTimeoutMs },
        ProcessedWebhookEventsService,
        JobContext,
        EventContext,
        WorkerLists
      ],
      exports: [PrismaService, ProcessedWebhookEventsService, JobContext, EventContext, WorkerLists]
    }
  }
}
