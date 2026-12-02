// What a unit of work may see once Row-Level Security is on (Step 7.1): the stores and the
// organizations of the caller, and the person when the work is theirs (an avatar, a notification of
// several stores). All of it becomes transaction-local settings, see PrismaService.
export interface TenantContext {
  storeIds: readonly string[]
  organizationIds: readonly string[]
  // The person the work acts for: `app.user_id`, read by the policies of the rows that belong to a person. Empty when the work
  // is not a person's (a job of a store)
  userId?: string | undefined
  // How long the transaction waits for a lock before the database gives up (55P03), in milliseconds. Set only by JobContext (the api's
  // limit is on its role); undefined leaves the setting of the role as it is.
  lockTimeoutMs?: number | undefined
}

// The switch of Row-Level Security for the requests of the api (`RLS_CONTEXT`): a provider token, so that the interceptor reads a
// boolean and not the environment. It lives here, with no import of the env, so that a unit spec can build the interceptor; the
// module that provides it (RlsContextPlatformModule) reads the validated env.
export const RLS_CONTEXT_ENABLED = Symbol('RLS_CONTEXT_ENABLED')

// What JobContext waits for a lock, in milliseconds: a provider token like RLS_CONTEXT_ENABLED, so each app says its own value (the worker
// JobLockTimeout or JOB_LOCK_TIMEOUT_MS, the api ApiLockTimeout) and the class reads no environment.
export const JOB_LOCK_TIMEOUT_MS = Symbol('JOB_LOCK_TIMEOUT_MS')
