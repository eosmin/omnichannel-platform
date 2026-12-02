import { type DynamicModule, Module } from '@nestjs/common'

import { AppRoles } from '@platform/core/config'
import { env } from '@platform/core/config/env'
import { DatabaseModule } from '@platform/core/database'
import { isDeployedEnvironment } from '@platform/core/env-rules'
import { EventBusModule, EventsBridgeModes } from '@platform/core/event-bus'
import { LoggerModule } from '@platform/core/logger'
import { MetricsModule, metricsAccessOf } from '@platform/core/metrics-module'
import { queuePrefixFor } from '@platform/core/queues-module'
import { RedisModule } from '@platform/core/redis'

import { AuthPlatformModule } from './auth-platform.module'
import { AuthenticatedUserRateLimitPlatformModule } from './authenticated-user-rate-limit-platform.module'
import { databaseOptionsOf, jobLockTimeoutOf } from './database-options'
import { HealthModule } from './health/health.module'
import { HttpErrorsModule } from './http-errors.module'
import { applyLocalCommandsUrlPolicy } from './local-commands-url-policy'
import { MagicLinkLimitPlatformModule } from './magic-link-limit-platform.module'
import { OutboundFlagsPlatformModule } from './outbound-flags-platform.module'
import { isRequireContextOn, RlsContextPlatformModule } from './rls-context-platform.module'
import { StoragePlatformModule } from './storage-platform.module'
import { ThrottlerPlatformModule } from './throttler'
import { TrustProxyModule } from './trust-proxy.module'

// One entry per role, so that a role added later has to say what it does with the bridge
const BRIDGE_MODES = {
  [AppRoles.API]: EventsBridgeModes.SUBSCRIBE,
  [AppRoles.WORKER]: EventsBridgeModes.PUBLISH
} as const

export interface HttpPlatformOptions {
  // The names of secret fields that the plugins declare, which the logger removes besides its own list. The app
  // that composes the plugins passes them: the core knows no plugin.
  redactedKeys?: readonly string[]
}

// What every HTTP service of the platform (api and worker) is made of, configured from the validated
// env: logging, metrics, the database, the event bus, Redis, object storage, the rate limit, the access tokens, the
// error contract and the health routes. The apps never read the env themselves.
@Module({})
export class HttpPlatformModule {
  static forRoot(options: HttpPlatformOptions = {}): DynamicModule {
    // Before Nest builds a provider: a manifest is read, and a plugin called, only after this
    applyLocalCommandsUrlPolicy(env)
    return {
      module: HttpPlatformModule,
      imports: [
        LoggerModule.forRoot({
          level: env.LOG_LEVEL,
          pretty: env.NODE_ENV === 'development',
          redactedKeys: options.redactedKeys ?? []
        }),
        MetricsModule.forRoot(
          metricsAccessOf({
            deployed: isDeployedEnvironment(env.NODE_ENV),
            bearerToken: env.METRICS_BEARER_TOKEN
          })
        ),
        DatabaseModule.forRoot(
          databaseOptionsOf({
            nodeEnv: env.NODE_ENV,
            databaseUrl: env.DATABASE_URL,
            replicaUrl: env.DATABASE_REPLICA_URL,
            requireContext: isRequireContextOn(),
            appRole: env.APP_ROLE,
            poolConnectTimeoutMs: env.DATABASE_POOL_CONNECT_TIMEOUT_MS
          }),
          // A job waits for a lock as long as its own setting says; the api keeps the limit of its role for what it opens
          jobLockTimeoutOf({ appRole: env.APP_ROLE, configuredMs: env.JOB_LOCK_TIMEOUT_MS })
        ),
        // The worker has no sockets: what it announces goes to the api instances through Redis
        EventBusModule.forRoot({
          mode: BRIDGE_MODES[env.APP_ROLE],
          prefix: queuePrefixFor(env.DATABASE_URL, env.QUEUE_PREFIX)
        }),
        RedisModule.forRoot({ url: env.REDIS_URL }),
        StoragePlatformModule,
        MagicLinkLimitPlatformModule,
        AuthenticatedUserRateLimitPlatformModule,
        OutboundFlagsPlatformModule,
        RlsContextPlatformModule,
        ThrottlerPlatformModule, // Before the auth module: the rate limit is checked first
        AuthPlatformModule,
        TrustProxyModule,
        HttpErrorsModule,
        HealthModule
      ]
    }
  }
}
