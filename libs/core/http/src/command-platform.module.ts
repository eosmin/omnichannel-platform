import { Module } from '@nestjs/common'

import { AppRoles } from '@platform/core/config'
import { env, envSource } from '@platform/core/config/env'
import { DatabaseModule, utcSessionUrl } from '@platform/core/database'
import { LoggerModule } from '@platform/core/logger'

import { databaseOptionsOf, jobLockTimeoutOf } from './database-options'
import { isRequireContextOn } from './rls-context-platform.module'

// What a one-off command of an operator is made of, from the validated env of the service it stands in for: the logger and the database, opened
// as that service opens it but with its sessions in UTC (it may run before the migration that sets the zone of the roles). No Redis, no queue,
// no replica.
@Module({
  imports: [
    LoggerModule.forRoot({ level: env.LOG_LEVEL, pretty: false, redactedKeys: [] }),
    DatabaseModule.forRoot(
      databaseOptionsOf({
        nodeEnv: env.NODE_ENV,
        databaseUrl: utcSessionUrl(env.DATABASE_URL),
        replicaUrl: undefined,
        requireContext: isRequireContextOn(),
        appRole: env.APP_ROLE,
        poolConnectTimeoutMs: env.DATABASE_POOL_CONNECT_TIMEOUT_MS
      }),
      jobLockTimeoutOf({ appRole: env.APP_ROLE, configuredMs: env.JOB_LOCK_TIMEOUT_MS })
    )
  ]
})
export class CommandPlatformModule {}

// The variables a command reads outside the validated schema of its service (the apps do not read the env themselves)
export const commandEnvSource = envSource

// Read as the variables are now and not as parsed at import: the default of the schema is the api, which a command of the worker must not take
export const isCommandOfTheWorker = (): boolean =>
  envSource(['APP_ROLE'])['APP_ROLE'] === AppRoles.WORKER
