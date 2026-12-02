import { AppRoles } from '@platform/core/config'
import type { PrismaServiceOptions } from '@platform/core/database'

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
