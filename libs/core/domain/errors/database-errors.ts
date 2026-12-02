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
