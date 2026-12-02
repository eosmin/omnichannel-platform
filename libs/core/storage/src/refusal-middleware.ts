import type { S3Client } from '@aws-sdk/client-s3'

import { StorageRefusedError } from '@platform/core/errors'

// What an answer of the store looks like when the SDK raises it. `$response` is what it has when the body could not be read
interface SdkError {
  name?: unknown
  $metadata?: { httpStatusCode?: number; requestId?: unknown }
  $response?: { statusCode?: number }
}

// Every error the store answered with leaves the client reduced to a list of what is allowed. It is done here, on the client, and not by
// each operation or by the logger: a list of names to hide would have to follow whatever a store puts in its answers. An error with no
// answer (a connection, a limit of time) is left as it is: the service names those
export function reduceRefusals(client: S3Client): void {
  client.middlewareStack.add(
    next => async args => {
      try {
        return await next(args)
      } catch (error) {
        const { name, $metadata, $response } = error as SdkError
        const status = $metadata?.httpStatusCode ?? $response?.statusCode
        if (status === undefined) throw error
        throw new StorageRefusedError(name, status, $metadata?.requestId)
      }
    },
    // The outermost step: the retries of the SDK still read the whole error
    { step: 'initialize', priority: 'high', name: 'reduceStorageRefusals' }
  )
}
