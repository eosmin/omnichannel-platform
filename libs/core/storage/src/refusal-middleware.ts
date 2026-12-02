import type { S3Client } from '@aws-sdk/client-s3'

import { StorageRefusedError, StorageUnavailableError } from '@platform/core/errors'

import { UNREACHABLE_CODES } from './storage.constants'

// What an error of the SDK holds that is read here. `$fault` is on an answer the SDK read: it copies every element of the XML of the store
// onto that error, so nothing else of it can be believed. `$response` is what it has when the body could not be read
interface SdkError {
  name?: string
  code?: unknown
  $fault?: unknown
  $metadata?: { httpStatusCode?: number; requestId?: unknown }
  $response?: { statusCode?: number }
}

// An answer of Node that is not HTTP: the error keeps the bytes it could not parse
const PARSE_ERROR_CODE = /^HPE_[A-Z_]+$/

// The reason of an error that is not an answer of the store but its absence, else undefined
function absence(error: unknown): string | undefined {
  if (error instanceof StorageUnavailableError) return error.reason
  const { name, code } = error as SdkError
  const named = typeof code === 'string' ? code : undefined
  if (named !== undefined && (UNREACHABLE_CODES.has(named) || PARSE_ERROR_CODE.test(named))) {
    return named
  }
  return name === 'TimeoutError' ? (named ?? name) : undefined
}

// What may leave the client in place of an error
function reduced(error: unknown): unknown {
  const { name, $fault, $metadata, $response } = error as SdkError
  // Before the status: the SDK puts it also on the loss of a connection while the body of an answer is read
  const reason = $fault === undefined ? absence(error) : undefined
  if (reason !== undefined) return new StorageUnavailableError(reason)
  const status = $metadata?.httpStatusCode ?? $response?.statusCode
  return status === undefined ? error : new StorageRefusedError(name, status, $metadata?.requestId)
}

// Every error the store answered with, and every failure to reach it that is listed (`UNREACHABLE_CODES`, an unreadable answer, a time
// out), leaves the client reduced to a list of what is allowed. It is done here,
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
