// PostgreSQL's SQLSTATE for "canceling statement due to lock timeout" (lock_not_available)
const LOCK_NOT_AVAILABLE = '55P03'
// PostgreSQL's SQLSTATE for "insufficient_privilege": what a row-level security policy answers (WITH CHECK or USING) when it refuses a row
export const PostgresSqlStates = { INSUFFICIENT_PRIVILEGE: '42501' } as const
const INSUFFICIENT_PRIVILEGE = PostgresSqlStates.INSUFFICIENT_PRIVILEGE
const MAX_DEPTH = 6
// The places an error keeps the error that caused it, walked by both checks below
const CAUSE_KEYS = ['cause', 'meta', 'driverAdapterError'] as const
// Prisma's code for a transaction that could not start in time (no connection of the pool free within `maxWait`) or that ran past its
// `timeout`: the database rolled it back and nothing was written
const TRANSACTION_API_ERROR = 'P2028'

// Prisma's code for "Transaction failed due to a write conflict or a deadlock", and the SQLSTATEs behind it: serialization_failure (40001) and
// deadlock_detected (40P01). The database rolled the transaction back and nothing was written
const TRANSACTION_CONFLICT_CODES: readonly string[] = ['P2034', '40001', '40P01']

// Whether a database error is a write conflict or a deadlock between two transactions. Found in the same places and to the same depth as the
// checks below, and the message is NOT read.
export function isTransactionConflictError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  const codes = [record['code'], record['originalCode']]
  if (codes.some(code => typeof code === 'string' && TRANSACTION_CONFLICT_CODES.includes(code))) {
    return true
  }
  return CAUSE_KEYS.some(key => isTransactionConflictError(record[key], depth + 1))
}

// How long a request of the api waits for a lock before the database gives up (PostgreSQL
// `lock_timeout`). Under the 15 s limit of a tenant transaction (prisma.service.ts), so the caller gets
// DATABASE_BUSY and not an expired transaction. It is set on the role `platform_app` by the migration
// 20261113120000_api_lock_timeout, whose literal a test keeps equal to `SQL`; the answer tells the client
// to come back after the same time.
export const ApiLockTimeout = { MS: 5_000, SQL: '5s', RETRY_AFTER_SECONDS: 5 } as const

// How long a request of the api waits for a free connection of the pool before the driver gives up (`connectionTimeoutMillis` of
// pg.Pool, whose default 0 waits for ever). A tenant transaction already gives up after its own `maxWait` of 5 s (prisma.service.ts),
// so this one never goes below it: the routes that read outside a tenant transaction (the public ones) get the same busy answer
// after the same time and not a request that hangs. Only the api sets it; the worker runs long jobs and decides its own.
export const ApiPoolConnectTimeout = { DEFAULT_MS: 5_000, MIN_MS: 5_000, MAX_MS: 60_000 } as const

// The texts pg and pg-pool give when no connection came free in time or a new one did not open in time. Whole messages, never a part:
// they are fixed texts of the driver, and a match on a part could turn an error that carries text a user typed into a retryable answer
// that is never reported
const POOL_CONNECT_TIMEOUT_MESSAGES: ReadonlySet<string> = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout'
])

// Whether an error is the pool of the database giving up on a connection (ApiPoolConnectTimeout). pg raises it as a plain Error with
// no code, so it is known by its whole message, in the error and in the errors it wraps (Prisma keeps it in `meta.driverAdapterError`),
// to a fixed depth so a cycle cannot loop.
export function isPoolConnectTimeoutError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  if (error instanceof Error && POOL_CONNECT_TIMEOUT_MESSAGES.has(error.message)) return true
  const record = error as Record<string, unknown>
  return CAUSE_KEYS.some(key => isPoolConnectTimeoutError(record[key], depth + 1))
}

// The SQLSTATEs of a database that does not take the connection: too_many_connections (53300, the limit of the role or of the server) and
// cannot_connect_now (57P03, the server is starting or shutting down); and the kind the driver adapter of Prisma gives to a server that
// cannot be reached at all (a refused connection). A network code such as ECONNREFUSED is NOT read by itself: a plugin, a carrier or a bucket
// can raise it too, and it would blame the database and hide a bug of an outbound call from the reports. The caller can try again; nothing ran
const DATABASE_UNREACHABLE_CODES: readonly string[] = ['53300', '57P03']
const DATABASE_NOT_REACHABLE_KIND = 'DatabaseNotReachable'

// PgBouncer says everything it refuses with the one SQLSTATE 08P01 (protocol_violation), so only its own text tells the cases apart. A
// text is read only in the record that carries that SQLSTATE, and whole (the texts of PgBouncer 1.25 and 1.26): a part of a message, or
// a message with another code, could be text a user typed and would turn a bug into a retryable answer that is never reported
const POOLER_SQLSTATE = '08P01'
// It has no server connection to give in time (query_wait_timeout) or takes no more clients. The query never reached the database
const POOLER_SATURATED_MESSAGES: ReadonlySet<string> = new Set([
  'query_wait_timeout',
  'no more connections allowed (max_client_conn)',
  'client connections exceeded (max_db_client_connections)',
  'client connections exceeded (max_user_client_connections)'
])
// It cannot get a connection from the database. The cached error in the middle is whatever the database answered it, so only the fixed
// ends are read
const POOLER_NO_SERVER_MESSAGE = 'client_login_timeout (server down)'
const POOLER_LOGIN_FAILING = {
  PREFIX: 'server login has been failing, cached error: ',
  SUFFIX: ' (server_login_retry)'
} as const

// What a pooler says in this record, if it carries its SQLSTATE
function poolerMessagesOf(record: Record<string, unknown>): string[] {
  if (record['code'] !== POOLER_SQLSTATE && record['originalCode'] !== POOLER_SQLSTATE) return []
  return [record['message'], record['originalMessage']].filter(
    (message): message is string => typeof message === 'string'
  )
}

// Whether a pooler gave up on a client because it is full: the caller can come back, as for a lock
export function isPoolerSaturatedError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  if (poolerMessagesOf(record).some(message => POOLER_SATURATED_MESSAGES.has(message))) return true
  return CAUSE_KEYS.some(key => isPoolerSaturatedError(record[key], depth + 1))
}

function isPoolerWithoutServer(message: string): boolean {
  return (
    message === POOLER_NO_SERVER_MESSAGE ||
    (message.startsWith(POOLER_LOGIN_FAILING.PREFIX) &&
      message.endsWith(POOLER_LOGIN_FAILING.SUFFIX))
  )
}

// Whether a database error is the server not taking the connection, asked directly or through a pooler. The codes are found in the same
// places and to the same depth as the checks above; a message is read only for what a pooler says
export function isDatabaseUnreachableError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  const codes = [record['code'], record['originalCode']]
  if (codes.some(code => typeof code === 'string' && DATABASE_UNREACHABLE_CODES.includes(code))) {
    return true
  }
  if (record['kind'] === DATABASE_NOT_REACHABLE_KIND) return true
  if (poolerMessagesOf(record).some(isPoolerWithoutServer)) return true
  return CAUSE_KEYS.some(key => isDatabaseUnreachableError(record[key], depth + 1))
}

// How long the transaction of a job (JobContext) waits for a lock before the database gives up with 55P03. Longer than the api's
// (a job is retried by its queue and nobody waits for an answer), and under the 15 s of a tenant transaction, so the wait ends
// before the transaction expires, for each wait: a job that waits for two locks one after the other can still run out of time between
// them (P2028), which is not counted as a lock timeout (the effective value is clamped to the limit of each transaction, see JobContext). Set with
// set_config(..., true) in the first statement of the transaction: transaction-local, so it is safe through PgBouncer. The env
// JOB_LOCK_TIMEOUT_MS (MIN_MS..MAX_MS) replaces MS in the worker. It does not limit how long a job runs, only how long it waits.
export const JobLockTimeout = {
  // The name of the setting that carries it
  SETTING: 'lock_timeout',
  // The unit it is written in, for set_config
  UNIT: 'ms',
  MS: 10_000,
  SQL: '10s',
  MIN_MS: 1_000,
  MAX_MS: 60_000,
  // What a transaction keeps for its own work after a wait that used the whole lock timeout
  MARGIN_MS: 1_000
} as const

// Whether a database error is the server giving up on a lock after `lock_timeout`. The error reaches
// the code in more than one shape: from the driver as `{ code }`, and from Prisma as P2010 with the
// driver error in `meta.driverAdapterError.cause.originalCode`. Looked for by walking the places the
// code is kept, to a fixed depth so a cycle cannot loop. The message is NOT read: it can carry text a
// user typed (a name, a note), and a match on it would turn an unrelated failure into a retryable 503
// that is never reported.
export function isLockTimeoutError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  if (record['code'] === LOCK_NOT_AVAILABLE || record['originalCode'] === LOCK_NOT_AVAILABLE) {
    return true
  }
  return CAUSE_KEYS.some(key => isLockTimeoutError(record[key], depth + 1))
}

// Whether Prisma gave up on a transaction because it waited too long for a connection or ran over its time (P2028). A burst of writes that
// queue on one lock of the books (the settings row of the finance ledger) holds a connection each until the pool runs out; the ones that
// wait past `maxWait` fail with this code. It is the same busy answer as a lock timeout: nothing was written, so the caller can come back
// (HC-021). Looked for in the same places and to the same depth, and the message is not read.
export function isTransactionWaitError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  if (record['code'] === TRANSACTION_API_ERROR) return true
  return CAUSE_KEYS.some(key => isTransactionWaitError(record[key], depth + 1))
}

// Whether a database error is a refusal of the database for lack of privilege (SQLSTATE 42501): what a row-level security policy answers,
// and also what a missing GRANT answers, so a match is NOT proof of a policy. Found in the same places and to the same
// depth as the checks above, and the message is NOT read. It says only that a policy refused the statement: whether the row it was
// meant for is still there is for the caller to look up, in a new unit of work (the refusal leaves the transaction aborted).
export function isRowLevelSecurityError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  if (
    record['code'] === INSUFFICIENT_PRIVILEGE ||
    record['originalCode'] === INSUFFICIENT_PRIVILEGE
  ) {
    return true
  }
  return CAUSE_KEYS.some(key => isRowLevelSecurityError(record[key], depth + 1))
}
