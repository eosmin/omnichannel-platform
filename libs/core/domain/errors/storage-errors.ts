// The storage did not answer in time, or answered that it can not (5xx). It carries nothing of the request (endpoint, bucket, key) or of
// the answer: it may reach a log, a job or the filter of the api, which answers it as a dependency that is not available. A job that gets
// it is retried like any other failure.
export const STORAGE_RETRY_AFTER_SECONDS = 5

const REASON = /^[A-Za-z0-9_]{1,64}$/

export class StorageUnavailableError extends Error {
  override readonly name = 'StorageUnavailableError'

  // `reason` is a code or the name of an error (`ECONNRESET`, `TimeoutError`, `HTTP507`), never a message: it tells a cut connection from a
  // silent store in the log. Anything not in the shape of a code is dropped, whoever gives it
  readonly reason: string

  constructor(reason: unknown) {
    const safe = typeof reason === 'string' && REASON.test(reason) ? reason : 'Unknown'
    super(`the object storage is not available (${safe})`)
    this.reason = safe
  }
}

export const isStorageUnavailableError = (error: unknown): error is StorageUnavailableError =>
  error instanceof Error && error.name === 'StorageUnavailableError'

// A code of S3 (`AccessDenied`) and the id it gives a request. Both are written by the store, so they are kept only in this shape
const STORE_CODE = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const STORE_REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/
const UNKNOWN_STORE_CODE = 'StorageRefused'
// Names that mean something else here (`Error` is what an unreadable error is called): a store may not take them
const RESERVED_NAMES: readonly string[] = [
  'Error',
  'StorageUnavailableError',
  'TimeoutError',
  'AbortError'
]

// An error the store answered with, reduced to what may reach a log or Sentry: its code, the status and the id of the request. The error
// of the SDK it replaces carries, as fields, every element of the answer (the string to sign, the canonical request with bucket and key,
// ...), so nothing of it is kept, not even as `cause`. The name and `$metadata` keep the shape the callers read
export class StorageRefusedError extends Error {
  readonly $metadata: { httpStatusCode: number; requestId: string | undefined }

  constructor(code: unknown, status: number, requestId: unknown) {
    const named =
      typeof code === 'string' && !RESERVED_NAMES.includes(code) && STORE_CODE.test(code)
    const name = named ? code : UNKNOWN_STORE_CODE
    super(`the object storage answered with an error (${name}, ${status})`)
    this.name = name
    this.$metadata = {
      httpStatusCode: status,
      requestId:
        typeof requestId === 'string' && STORE_REQUEST_ID.test(requestId) ? requestId : undefined
    }
  }
}
