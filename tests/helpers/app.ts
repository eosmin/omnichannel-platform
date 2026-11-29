import { randomUUID } from 'node:crypto'

import { getQueueToken } from '@nestjs/bullmq'
import type { INestApplication, Type } from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Test, type TestingModuleBuilder } from '@nestjs/testing'
import { PinoLogger } from 'nestjs-pino'

import { localCarrierPlugin } from '@platform/carriers/local'
import { CREDENTIALS_KEY_CHECK_REDIS_KEY } from '@platform/core/crypto'
import { EventsBridge } from '@platform/core/event-bus'
import { configureHttpApp } from '@platform/core/http'
import { QueueNames } from '@platform/core/queues'
import { AuthenticatedUserRateLimitGuard } from '@platform/core/throttler'
import { CarrierRegistry } from '@platform/plugins/runtime'

import { AppModule } from '../../apps/api/src/app.module'
import { useRealtime } from '../../apps/api/src/modules/realtime/use-realtime'
import { TenantProbeController } from '../../apps/api/src/testing/tenant-probe.controller'

import { CapturedEmails } from './email'
import { CapturedQueue } from './queue'

// The app of the api as it runs, built from the same AppModule and configured by the same function
// as main.ts: the same guards, pipes, filters, prefix and security headers. Two things differ: the
// probe controller (the routes that prove the guards, see its file) plus the controllers a suite asks
// for, and the email queue, which keeps what it is given instead of sending it.
export async function createTestApp(
  extraControllers: Type[] = [],
  // For the suite that needs a provider of its own, like a shorter interval
  override: (builder: TestingModuleBuilder) => TestingModuleBuilder = builder => builder
): Promise<INestApplication> {
  const capturedEmails = new CapturedEmails()
  const builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: [TenantProbeController, ...extraControllers]
  })
    // The emails of a suite are read, not sent: see CapturedEmails
    .overrideProvider(getQueueToken(QueueNames.EMAIL))
    .useValue(capturedEmails)
    // The magic link has its own queue; the suites read both through the same capture
    .overrideProvider(getQueueToken(QueueNames.AUTH_EMAIL))
    .useValue(capturedEmails)
    // A reply is queued for the worker, and no suite wants one that would send it
    .overrideProvider(getQueueToken(QueueNames.OUTBOUND))
    .useValue(new CapturedQueue())
    // An export is queued for the worker; the suite reads it and runs the generator itself
    .overrideProvider(getQueueToken(QueueNames.EXPORTS))
    .useValue(new CapturedQueue())
    // A scan is queued for the worker; the suite reads it, and nothing is left in the development queue
    .overrideProvider(getQueueToken(QueueNames.HEAVY_PROCESSING))
    .useValue(new CapturedQueue())
    // The events a carrier pushed are queued for the worker; the suite reads them, and nothing is left in a development queue
    .overrideProvider(getQueueToken(QueueNames.WEBHOOKS))
    .useValue(new CapturedQueue())
    // The general budget per person (600 a minute, counted in the Redis every run shares) would cut the suites that make hundreds of
    // calls as one of a few users (tenant-isolation, the pooler): like the per-address limit they dodge with a fresh address, the
    // budget is not counted here. tests/api/authenticated-user-rate-limit.spec.ts puts the real guard back and proves it.
    .overrideProvider(AuthenticatedUserRateLimitGuard)
    .useValue({ canActivate: (): boolean => true })
    // The memory of the start check of the key of the credentials (Step 7.3) is one for each app: a suite that gives the app another key (the
    // ones of the switch of the binding) must not make the others see a wrong key, whatever the order of the suites
    .overrideProvider(CREDENTIALS_KEY_CHECK_REDIS_KEY)
    .useValue(`test:credentials-key-check:${randomUUID()}`)
    // The carriers of a suite are the fake ones it registers: a fake borrows the id of a carrier (there are only three), so the
    // official carriers must not hold them. The `local` courier stays, as it has no API to be replaced by.
    .overrideProvider(CarrierRegistry)
    .useFactory({
      inject: [PinoLogger],
      factory: (logger: PinoLogger): CarrierRegistry => {
        const registry = new CarrierRegistry(logger)
        registry.register(localCarrierPlugin)
        return registry
      }
    })
  const moduleRef = await override(builder).compile()
  const app = moduleRef.createNestApplication<NestExpressApplication>({
    bufferLogs: true,
    rawBody: true // As main.ts: a webhook signature is checked over the exact bytes
  })
  app.set('trust proxy', 1) // As TRUST_PROXY_HOPS says in helpers/env.ts
  useRealtime(app) // As main.ts does: before the app initializes
  await configureHttpApp(app)
  // Listening once, on the loopback only: supertest otherwise starts the server for each request and
  // closes it when the first one ends, so requests that run at the same time (Promise.all) lose the
  // server under their feet or reach whatever else got the port, which showed up as a request
  // answered with another status than the app gave, or reset, once in a few hundred
  await app.listen(0, '127.0.0.1')
  // The bridge subscribes when its connection is ready, after the boot: an event published right
  // after this returns would otherwise go to nobody
  await app.get(EventsBridge, { strict: false }).subscribed
  return app
}
