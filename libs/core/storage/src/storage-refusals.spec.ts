import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { inspect } from 'node:util'

import type { S3Client } from '@aws-sdk/client-s3'

import { StorageRefusedError, StorageUnavailableError } from '@platform/core/errors'

import { reduceRefusals } from './refusal-middleware'
import { createS3Client } from './storage.module'
import { StorageService } from './storage.service'

// A refusal of S3 carries, as fields of the error of the SDK, what was asked and how it was signed. Every value here is a mark: none of
// them may be anywhere in what comes out of the storage
const refusal = (code: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>MARK-MESSAGE</Message>` +
  '<AWSAccessKeyId>MARK-ACCESSKEY</AWSAccessKeyId><StringToSign>MARK-STRINGTOSIGN</StringToSign>' +
  '<SignatureProvided>MARK-SIGNATURE</SignatureProvided><StringToSignBytes>MARK-STSBYTES</StringToSignBytes>' +
  '<CanonicalRequest>PUT /MARK-BUCKET/MARK-KEY</CanonicalRequest><CanonicalRequestBytes>MARK-CRBYTES</CanonicalRequestBytes>' +
  '<BucketName>MARK-BUCKETNAME</BucketName><Key>MARK-KEYNAME</Key><HostId>MARK-HOSTID</HostId>' +
  '<RequestId>REQ1</RequestId></Error>'

type Answer = (request: IncomingMessage, response: ServerResponse) => void

const answering =
  (status: number, body: string, headers: Record<string, string> = {}): Answer =>
  (request, response) => {
    request.resume()
    response.writeHead(status, {
      'content-type': 'application/xml',
      'x-amz-request-id': 'REQ1',
      'x-amz-id-2': 'MARK-ID2',
      ...headers
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }

const servers: Server[] = []
const services: StorageService[] = []

async function storageAnswering(answer: Answer): Promise<StorageService> {
  const server = createServer(answer)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = createS3Client({
    bucket: 'MARK-BUCKET',
    region: 'us-east-1',
    accessKeyId: 'MARK-ACCESSKEY',
    secretAccessKey: 'secret',
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forcePathStyle: true
  })
  const service = new StorageService(client, 'MARK-BUCKET')
  services.push(service)
  return service
}

afterEach(() => {
  for (const service of services.splice(0)) service.onApplicationShutdown()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

async function failure(run: Promise<unknown>): Promise<Error> {
  try {
    await run
  } catch (error) {
    return error as Error
  }
  throw new Error('it did not fail')
}

// Everything the error holds, hidden properties and causes included
const everything = (error: unknown): string =>
  inspect(error, { showHidden: true, depth: 12, breakLength: Infinity })

type Operation = [string, (storage: StorageService) => Promise<unknown>]

const WITH_BODY: Operation[] = [
  ['put', storage => storage.put('MARK-KEY', Buffer.from('x'), 'a/b')],
  ['putStream', storage => storage.putStream('MARK-KEY', Readable.from([Buffer.from('x')]), 'a/b')],
  [
    'putStream in parts',
    storage => storage.putStream('MARK-KEY', Readable.from([Buffer.alloc(6 * 1024 * 1024)]), 'a/b')
  ],
  ['copy', storage => storage.copy('MARK-KEY', 'MARK-KEY2')],
  ['delete', storage => storage.delete('MARK-KEY')],
  ['list', storage => storage.list('MARK-KEY')],
  ['stream', storage => storage.stream('MARK-KEY')],
  ['readStart', storage => storage.readStart('MARK-KEY', 10)]
]
const WITHOUT_BODY: Operation[] = [
  ['head', storage => storage.head('MARK-KEY')],
  ['checkBucket', storage => storage.checkBucket(5_000)]
]

describe.each([
  [403, 'SignatureDoesNotMatch'],
  [403, 'InvalidAccessKeyId'],
  [400, 'InvalidRequest']
])('a refusal of the store (%i %s)', (status, code) => {
  it.each(WITH_BODY)('%s keeps only the code, the status and the request id', async (_n, run) => {
    const error = await failure(run(await storageAnswering(answering(status, refusal(code)))))
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(error).toMatchObject({
      name: code,
      $metadata: { httpStatusCode: status, requestId: 'REQ1' }
    })
    expect(error.message).toBe(`the object storage answered with an error (${code}, ${status})`)
    expect(error.cause).toBeUndefined()
    expect(everything(error)).not.toContain('MARK-')
  })

  it.each(WITHOUT_BODY)('%s, which has no body, keeps no more', async (_n, run) => {
    const error = await failure(run(await storageAnswering(answering(status, refusal(code)))))
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(error).toMatchObject({ $metadata: { httpStatusCode: status } })
    expect(error.cause).toBeUndefined()
    expect(everything(error)).not.toContain('MARK-')
  })
})

describe('what a third party writes in the fields that are kept', () => {
  it.each([
    ['a code with spaces and a path', 'MARK-CODE /bucket/key'],
    ['a very long code', `MARK-${'a'.repeat(200)}`]
  ])('drops %s', async (_name, code) => {
    const storage = await storageAnswering(answering(403, refusal(code)))
    const error = await failure(storage.delete('k'))
    expect(error.name).toBe('StorageRefused')
    expect(everything(error)).not.toContain('MARK-')
  })

  it('drops a request id that is not one', async () => {
    const storage = await storageAnswering(
      answering(403, '', { 'x-amz-request-id': 'MARK-ID with spaces' })
    )
    const error = await failure(storage.delete('k'))
    expect(everything(error)).not.toContain('MARK-')
  })

  it('keeps nothing of a body that is not the XML of S3', async () => {
    const storage = await storageAnswering(
      answering(403, '<html><body>MARK-PROXY <p></body>', { 'content-type': 'text/html' })
    )
    const error = await failure(storage.delete('k'))
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(everything(error)).not.toContain('MARK-')
  })
})

describe('what the status still decides', () => {
  it('an object that is not there is null', async () => {
    const storage = await storageAnswering(answering(404, refusal('NoSuchKey')))
    await expect(storage.head('k')).resolves.toBeNull()
    await expect(storage.stream('k')).resolves.toBeNull()
    await expect(storage.readStart('k', 10)).resolves.toBeNull()
  })

  it('a pinned object that changed is not copied', async () => {
    const storage = await storageAnswering(answering(412, refusal('PreconditionFailed')))
    await expect(storage.copy('a', 'b', 'etag')).resolves.toBe(false)
  })

  it('a range over an empty object has no bytes', async () => {
    const storage = await storageAnswering(answering(416, refusal('InvalidRange')))
    await expect(storage.readStart('k', 10)).resolves.toEqual(Buffer.alloc(0))
  })

  it('a store that can not do its part is still not available', async () => {
    const storage = await storageAnswering(answering(500, refusal('InternalError')))
    const error = await failure(storage.delete('k'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(error.cause).toBeUndefined()
    expect(everything(error)).not.toContain('MARK-')
  })
})

// What the client does with an error, whatever raised it. Given by hand: under jest an error of Node itself is of another realm
async function leaving(raw: Error): Promise<Error> {
  let step: ((next: () => Promise<never>) => (args: unknown) => Promise<unknown>) | undefined
  reduceRefusals({
    middlewareStack: { add: (middleware: typeof step) => (step = middleware) }
  } as unknown as S3Client)
  return failure((step as NonNullable<typeof step>)(() => Promise.reject(raw))({}))
}

describe('what leaves the client', () => {
  // The SDK of today gives `$metadata` to every answer; one with the hidden response only is still an answer
  it('reduces an error that only holds the hidden response', async () => {
    const raw = Object.assign(new Error('MARK-MESSAGE'), { $response: { statusCode: 403 } })
    const error = await leaving(raw)
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(everything(error)).not.toContain('MARK-')
  })

  // The status of the answer is on the error when the connection is lost while its body is read
  it.each<[string, object, string]>([
    [
      'a connection reset',
      { code: 'ECONNRESET', $metadata: { httpStatusCode: 403 } },
      'ECONNRESET'
    ],
    ['a cut for silence', new StorageUnavailableError('IdleBody'), 'IdleBody'],
    ['a time out', { name: 'TimeoutError', $metadata: { httpStatusCode: 403 } }, 'TimeoutError'],
    ['a refused connection', { code: 'ECONNREFUSED' }, 'ECONNREFUSED'],
    // Its `rawPacket` holds the bytes of the answer
    ['an answer that is not HTTP', { code: 'HPE_INVALID_HEADER_TOKEN' }, 'HPE_INVALID_HEADER_TOKEN']
  ])('says the storage is not available for %s', async (_name, fields, reason) => {
    const raw =
      fields instanceof Error
        ? Object.assign(fields, { $metadata: { httpStatusCode: 403 }, extra: 'MARK-EXTRA' })
        : Object.assign(new Error('MARK-HOST:9000'), { rawPacket: 'MARK-PACKET' }, fields)
    const error = await leaving(raw)
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect((error as StorageUnavailableError).reason).toBe(reason)
    expect(everything(error)).not.toContain('MARK-')
  })

  it('leaves an abort and an error of its own code as they are', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(await leaving(abort)).toBe(abort)
  })

  it.each<[unknown, number]>([
    ['Error', 200],
    ['Unknown', 503]
  ])('does not call a refusal what is not one (%s, %i)', async (name, status) => {
    const error = await leaving(
      Object.assign(new Error('x'), { name, $metadata: { httpStatusCode: status } })
    )
    expect(error.message).toBe(
      `the object storage answered with an error (${name === 'Error' ? 'StorageRefused' : String(name)}, ${status})`
    )
  })
})

// The message of the system names the host and port. Given by a double: under jest an error of Node itself is of another realm
describe('a store that can not be reached', () => {
  it('keeps no cause', async () => {
    const system = Object.assign(new Error('connect ECONNREFUSED MARK-HOST:9000'), {
      code: 'ECONNREFUSED'
    })
    const storage = new StorageService(
      { send: jest.fn().mockRejectedValue(system), destroy: jest.fn() } as unknown as S3Client,
      'MARK-BUCKET'
    )
    const error = await failure(storage.delete('MARK-KEY'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(error.cause).toBeUndefined()
    expect(everything(error)).not.toContain('MARK-')
  })
})
