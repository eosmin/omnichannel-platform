// The storage did not answer in time, or answered that it can not (5xx). It carries nothing of the request (endpoint, bucket, key) or of
// the answer: it may reach a log, a job or the filter of the api, which answers it as a dependency that is not available. A job that gets
// it is retried like any other failure.
export const STORAGE_RETRY_AFTER_SECONDS = 5

export class StorageUnavailableError extends Error {
  override readonly name = 'StorageUnavailableError'

  // `reason` is a code or the name of an error (`ECONNRESET`, `TimeoutError`, `HTTP507`), never a message: it tells a cut connection from a
  // silent store in the log
  constructor(readonly reason: string) {
    super('the object storage is not available')
  }
}

export const isStorageUnavailableError = (error: unknown): error is StorageUnavailableError =>
  error instanceof Error && error.name === 'StorageUnavailableError'
