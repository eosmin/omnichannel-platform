import type { S3Client } from '@aws-sdk/client-s3'

import { StorageRefusedError, StorageUnavailableError } from '@platform/core/errors'

import { UNREACHABLE_CODES } from './storage.constants'

// What an error of the SDK holds that is read here. `$response` is what it has when the body could not be read
interface SdkError {
  name?: string
  code?: unknown
  $metadata?: { httpStatusCode?: number; requestId?: unknown }
  $response?: { statusCode?: number }
}

// An answer of Node that is not HTTP: the error keeps the bytes it could not parse
const PARSE_ERROR_CODE = /^HPE_[A-Z0-9_]+$/

// The SDK copies every element of the XML of a store onto the error it builds from an answer, `code` and `name` included, so those are
// believed only on an error the transport itself raised. Which ones those are is noted by the object, where they are raised: nothing a
// store writes can make an error one of them. One that is not noted is, at worst, taken as a refusal
type FromTransport = WeakSet<object>

// The reason of an error that is not an answer of the store but its absence, else undefined
function absence(error: unknown, fromTransport: FromTransport): string | undefined {
  // Our own, raised by the watch of an idle body: no answer can make an instance of it
  if (error instanceof StorageUnavailableError) return error.reason
  if (typeof error !== 'object' || error === null || !fromTransport.has(error)) return undefined
  const { name, code } = error as SdkError
  const named = typeof code === 'string' ? code : undefined
  if (named !== undefined && (UNREACHABLE_CODES.has(named) || PARSE_ERROR_CODE.test(named))) {
    return named
  }
  return name === 'TimeoutError' ? (named ?? name) : undefined
}

// What may leave the client in place of an error
function reduced(error: unknown, fromTransport: FromTransport): unknown {
  // Before the status: the SDK puts it also on the loss of a connection while the body of an answer is read
  const reason = absence(error, fromTransport)
  if (reason !== undefined) return new StorageUnavailableError(reason)
  const { name, $metadata, $response } = (error ?? {}) as SdkError
  const status = $metadata?.httpStatusCode ?? $response?.statusCode
  return status === undefined ? error : new StorageRefusedError(name, status, $metadata?.requestId)
}

// The body of an answer, which is a stream when the transport is HTTP
interface BodySource {
  response?: { body?: { once?: (event: 'error', listener: (error: object) => void) => void } }
}

// Every error the store answered with, and every failure to reach it that is listed (`UNREACHABLE_CODES`, an unreadable answer, a time
// out), leaves the client reduced to a list of what is allowed. It is done here, on the client, and not by each operation or by the
// logger: a list of names to hide would have to follow whatever a store puts in its answers. Any other error (an abort, a bad
// certificate) is left as it is
export function reduceRefusals(client: S3Client): void {
  const fromTransport: FromTransport = new WeakSet()
  // The innermost step, next to the transport: what fails here, or on the stream of the body, is the transport's
  client.middlewareStack.add(
    next => async args => {
      try {
        const output = await next(args)
        const { body } = (output as BodySource).response ?? {}
        body?.once?.('error', error => fromTransport.add(error))
        return output
      } catch (error) {
        if (typeof error === 'object' && error !== null) fromTransport.add(error)
        throw error
      }
    },
    { step: 'deserialize', priority: 'low', name: 'noteStorageTransportErrors' }
  )
  client.middlewareStack.add(
    next => async args => {
      try {
        return await next(args)
      } catch (error) {
        throw reduced(error, fromTransport)
      }
    },
    // The outermost step: the retries of the SDK still read the whole error
    { step: 'initialize', priority: 'high', name: 'reduceStorageRefusals' }
  )
}
