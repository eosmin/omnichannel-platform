import { AppRoles } from '@platform/core/config'
import type { PrismaServiceOptions } from '@platform/core/database'
import { ApiLockTimeout, JobLockTimeout } from '@platform/core/errors'

// What the api and the worker (both load HttpPlatformModule) give their database service. A function of plain values, so a unit spec can read what a
// deploy gets without the validated env: the check of the zone of the sessions (migration 20270328130000) is ON everywhere but in the suites, which
// run sessions of their own (NODE_ENV test) to prove the zone of the SQL.
export function databaseOptionsOf(input: {
  nodeEnv: string
  databaseUrl: string
  replicaUrl: string | undefined
  requireContext: boolean
  appRole: string
  poolConnectTimeoutMs: number
}): PrismaServiceOptions {
  return {
    databaseUrl: input.databaseUrl,
    replicaUrl: input.replicaUrl,
    // A replica handle that could write (a role other than platform_replica_ro on a server that is not a standby) stops the start
    verifyReplicaRole: true,
    // A session that is not in UTC stops the start (migrate BEFORE the new build)
    verifySessionTimeZone: input.nodeEnv !== 'test',
    // With RLS_CONTEXT (api) or WORKER_RLS_CONTEXT (worker) on, a query with no tenant context throws instead of answering no rows
    requireContext: input.requireContext,
    // Only the api gives up on a connection that does not come: its public routes read outside a tenant transaction and would hang while
    // the pool is saturated. The worker shares this module and keeps the pool that waits, because its jobs are long
    connectionTimeoutMillis: input.appRole === AppRoles.API ? input.poolConnectTimeoutMs : undefined
  }
}

// How long a transaction opened by JobContext waits for a lock in this app. The worker waits as long as its own setting says (or the
// default of JobLockTimeout) and its queue retries the job; the api keeps what its database role carries (ApiLockTimeout), so a listener
// of the api that opens a job context is no looser than a request. A function of plain values, like databaseOptionsOf.
export function jobLockTimeoutOf(input: {
  appRole: (typeof AppRoles)[keyof typeof AppRoles]
  configuredMs: number | undefined
}): number {
  if (input.appRole !== AppRoles.WORKER) return ApiLockTimeout.MS
  return input.configuredMs ?? JobLockTimeout.MS
}
