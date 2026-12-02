// The storage did not answer in time. It carries nothing of the request (endpoint, bucket, key): it may reach a log, a job or the filter of
// the api, which answers it as a dependency that is not available. A job that gets it is retried like any other failure.
export const STORAGE_RETRY_AFTER_SECONDS = 5

export class StorageUnavailableError extends Error {
  override readonly name = 'StorageUnavailableError'

  // `reason` is a code or the name of an error (`ECONNRESET`, `TimeoutError`), never a message: it tells a cut connection from a
  // silent store in the log
  constructor(readonly reason: string) {
    super('the object storage did not answer in time')
  }
}

export const isStorageUnavailableError = (error: unknown): error is StorageUnavailableError =>
  error instanceof Error && error.name === 'StorageUnavailableError'
