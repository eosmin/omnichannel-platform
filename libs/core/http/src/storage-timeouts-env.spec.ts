import { storageTimeoutsFrom } from './storage-timeouts-env'

it('takes each limit of the storage from its own variable', () => {
  expect(
    storageTimeoutsFrom({
      S3_CONNECTION_TIMEOUT_MS: 1,
      S3_IDLE_TIMEOUT_MS: 2,
      S3_OPERATION_TIMEOUT_MS: 3,
      S3_COPY_TIMEOUT_MS: 4
    })
  ).toEqual({ connectionMs: 1, idleMs: 2, operationMs: 3, copyMs: 4 })
})
