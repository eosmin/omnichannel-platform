import { BullModule } from '@nestjs/bullmq'
import { type DynamicModule, Module } from '@nestjs/common'

import { QueueNames } from '@platform/core/queues'

import { QueueJobOptions } from './queue-job-options'
import { QueuesRegistry } from './queues-registry'

export interface QueuesModuleOptions {
  redisUrl: string
  // Namespaces the keys in Redis (BullMQ defaults to "bull"); the integration suites use their own
  prefix?: string
  // True for the process that only ENQUEUES (the api): its connections do not keep the commands that find Redis down waiting for it to
  // come back (`enableOfflineQueue: false`), so `queue.add` fails in milliseconds and the global filter answers 503 with Retry-After
  // instead of the request hanging. The worker must not set it: it consumes with blocking connections that have to survive a restart of
  // Redis. Limit: when Redis is already down at start-up the first `add` still waits for the first connection (the readiness is red then).
  producerOnly?: boolean
}

// What a connection of BullMQ is given (exported for its spec)
export function queueConnectionOptions(options: QueuesModuleOptions): {
  url: string
  maxRetriesPerRequest: null
  enableOfflineQueue?: false
} {
  return {
    url: options.redisUrl,
    // BullMQ requires maxRetriesPerRequest: null on its blocking connections
    maxRetriesPerRequest: null,
    ...(options.producerOnly === true ? { enableOfflineQueue: false as const } : {})
  }
}

// Imported by the api (producers) and by the worker (consumers): only the worker registers
// processors. Queues come from @nestjs/bullmq, never from a module-level `new Queue()`.
@Module({})
export class QueuesModule {
  static forRoot(options: QueuesModuleOptions): DynamicModule {
    const queues = Object.values(QueueNames).map(name =>
      BullModule.registerQueue({ name, defaultJobOptions: QueueJobOptions[name] })
    )
    return {
      module: QueuesModule,
      imports: [
        BullModule.forRoot({
          connection: queueConnectionOptions(options),
          ...(options.prefix === undefined ? {} : { prefix: options.prefix })
        }),
        ...queues
      ],
      providers: [QueuesRegistry],
      exports: [...queues, QueuesRegistry]
    }
  }
}
