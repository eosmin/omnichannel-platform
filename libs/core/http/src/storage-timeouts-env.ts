import type { Env } from '@platform/core/config'
import type { StorageTimeouts } from '@platform/core/storage'

type StorageTimeoutVariables = Pick<
  Env,
  | 'S3_CONNECTION_TIMEOUT_MS'
  | 'S3_IDLE_TIMEOUT_MS'
  | 'S3_OPERATION_TIMEOUT_MS'
  | 'S3_COPY_TIMEOUT_MS'
>

export const storageTimeoutsFrom = (env: StorageTimeoutVariables): StorageTimeouts => ({
  connectionMs: env.S3_CONNECTION_TIMEOUT_MS,
  idleMs: env.S3_IDLE_TIMEOUT_MS,
  operationMs: env.S3_OPERATION_TIMEOUT_MS,
  copyMs: env.S3_COPY_TIMEOUT_MS
})
