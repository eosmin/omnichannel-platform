import type { S3Client } from '@aws-sdk/client-s3'

import {
  isStorageUnavailableError,
  StorageRefusedError,
  StorageUnavailableError
} from '@platform/core/errors'

import { UNREACHABLE_CODES } from './storage.constants'

// What an error of the SDK holds that is read here. `$response` is what it has when the body could not be read
interface SdkError {
  name?: string
  code?: string
  $metadata?: { httpStatusCode?: number; requestId?: unknown }
  $response?: { statusCode?: number }
}

// An answer of Node that is not HTTP: the error keeps the bytes it could not parse
const PARSE_ERROR_PREFIX = 'HPE_'

// What may leave the client in place of an error
function reduced(error: unknown): unknown {
  // Before the status: the SDK puts it also on the loss of a connection while the body of an answer is read
  if (isStorageUnavailableError(error)) return new StorageUnavailableError(error.reason)
  const { name, code, $metadata, $response } = error as SdkError
  if (code !== undefined && (UNREACHABLE_CODES.has(code) || code.startsWith(PARSE_ERROR_PREFIX))) {
    return new StorageUnavailableError(code)
  }
  if (name === 'TimeoutError') return new StorageUnavailableError(code ?? name)
  const status = $metadata?.httpStatusCode ?? $response?.statusCode
  return status === undefined ? error : new StorageRefusedError(name, status, $metadata?.requestId)
}

// Every error the store answered with, or that names its address, leaves the client reduced to a list of what is allowed. It is done here,
// on the client, and not by each operation or by the logger: a list of names to hide would have to follow whatever a store puts in its
// answers. Any other error (an abort, a bad certificate) is left as it is
export function reduceRefusals(client: S3Client): void {
  client.middlewareStack.add(
    next => async args => {
      try {
        return await next(args)
      } catch (error) {
        throw reduced(error)
      }
    },
    // The outermost step: the retries of the SDK still read the whole error
    { step: 'initialize', priority: 'high', name: 'reduceStorageRefusals' }
  )
}
