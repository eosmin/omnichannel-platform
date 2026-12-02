import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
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

// Whatever raises it, the reason is a code in shape or nothing: it goes to the log
describe('the reason of an unavailable store', () => {
  it.each(['ECONNRESET', 'HTTP507', 'IdleBody', 'HPE_INVALID_HEADER_TOKEN', 'TimeoutError'])(
    'keeps %s',
    reason => {
      expect(new StorageUnavailableError(reason).reason).toBe(reason)
    }
  )

  it.each<[string, unknown]>([
    ['free text', 'MARK bucket/key'],
    ['a long one', 'M'.repeat(65)],
    ['not text', { MARK: 1 }],
    ['nothing', undefined]
  ])('drops %s', (_name, reason) => {
    const error = new StorageUnavailableError(reason)
    expect(error.reason).toBe('Unknown')
    expect(everything(error)).not.toMatch(/MARK|MMMM/)
  })
})

// The SDK copies every element of the answer onto its error, so a store (or a proxy) can write the fields that tell the errors of Node and
// our own apart
describe('an answer that dresses up as something else', () => {
  const dressed = (elements: string): string => `<?xml version="1.0"?><Error>${elements}</Error>`

  it.each([
    ['a code like the one of a parse error', '<Code>AccessDenied</Code><code>HPE_ MARK-KEY</code>'],
    ['the code of a lost connection', '<Code>AccessDenied</Code><code>ECONNRESET</code>'],
    [
      'our own error with a reason',
      '<Code>StorageUnavailableError</Code><reason>MARK-KEY</reason>'
    ],
    ['the name of a time out', '<Code>TimeoutError</Code>'],
    ['a time out with a code of its own', '<Code>TimeoutError</Code><code>MARK-KEY</code>'],
    ['a parse error code in shape', '<Code>AccessDenied</Code><code>HPE_MARK</code>'],
    [
      'a name element',
      '<Code>AccessDenied</Code><name>StorageUnavailableError</name><reason>MARK-KEY</reason>'
    ],
    ['a code that is not text', '<Code>AccessDenied</Code><code><x>MARK-KEY</x></code>']
  ])('stays a refusal with %s', async (_name, elements) => {
    const storage = await storageAnswering(answering(403, dressed(elements)))
    const error = await failure(storage.delete('k'))
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(error.name).not.toMatch(/^(StorageUnavailableError|TimeoutError|AbortError)$/)
    expect(everything(error)).not.toContain('MARK-')
  })

  // Some codes pick a class of the SDK, and the one of its base leaves `$fault` with no value on an answer it did read
  describe.each([
    'S3ServiceException',
    'smithy.ts.sdk.synthetic.com.amazonaws.s3#S3ServiceException',
    'NoSuchKey',
    'NotFound',
    'NoSuchBucket',
    'NoSuchUpload',
    'InvalidObjectState',
    'AccessDenied',
    'ServiceException',
    'UnknownError',
    'Unknown',
    'InternalError'
  ])('with the code %s', code => {
    it.each([
      '<name>TimeoutError</name><code>MARKSECRET</code>',
      '<code>HPE_MARKSECRET</code>',
      '<code>ECONNRESET</code>',
      '<code>EPERM</code>',
      '<$fault></$fault><$response>MARKSECRET</$response><code>ECONNRESET</code>'
    ])('and %s stays a refusal', async elements => {
      const storage = await storageAnswering(
        answering(403, dressed(`<Code>${code}</Code>${elements}`))
      )
      const error = await failure(storage.delete('k'))
      expect(error).toBeInstanceOf(StorageRefusedError)
      expect(error).toMatchObject({ $metadata: { httpStatusCode: 403 } })
      expect(everything(error)).not.toContain('MARKSECRET')
    })
  })

  it('a missing object with such an element is still missing', async () => {
    const storage = await storageAnswering(
      answering(404, dressed('<Code>NoSuchKey</Code><code><x>1</x></code>'))
    )
    await expect(storage.stream('k')).resolves.toBeNull()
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

type Next = (args: unknown) => Promise<unknown>

// The two steps the storage adds to a client: the one next to the transport and the outermost one
function steps(): { note: (next: Next) => Next; reduce: (next: Next) => Next } {
  const added = new Map<string, (next: Next) => Next>()
  reduceRefusals({
    middlewareStack: {
      add: (step: (next: Next) => Next, options: { name: string }) => added.set(options.name, step)
    }
  } as unknown as S3Client)
  return {
    note: added.get('noteStorageTransportErrors') as (next: Next) => Next,
    reduce: added.get('reduceStorageRefusals') as (next: Next) => Next
  }
}

// What the client does with an error. Given by hand: under jest an error of Node itself is of another realm, and the SDK wraps it, so
// the real ones can not be followed here. `transport` says whether the transport raised it, or the SDK built it from an answer
async function leaving(raw: Error, transport = true): Promise<Error> {
  const { note, reduce } = steps()
  const raise: Next = () => Promise.reject(raw)
  return failure(reduce(transport ? note(raise) : raise)({}))
}

// The other way an error is of the transport: the body of the answer fails while the SDK reads it, after the status arrived
describe('an answer whose body is lost', () => {
  it('is not available, whatever status it had', async () => {
    const { note, reduce } = steps()
    const body = new PassThrough()
    const lost = Object.assign(new Error('aborted'), {
      code: 'ECONNRESET',
      $metadata: { httpStatusCode: 403 }
    })
    const transport = note(() => Promise.resolve({ response: { body } }))
    const reading: Next = async args => {
      await transport(args)
      const read = once(body, 'end')
      body.destroy(lost)
      return read
    }
    const error = await failure(reduce(reading)({}))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect((error as StorageUnavailableError).reason).toBe('ECONNRESET')
  })
})

describe('what leaves the client', () => {
  // The SDK of today gives `$metadata` to every answer; one with the hidden response only is still an answer
  it('reduces an error that only holds the hidden response', async () => {
    const raw = Object.assign(new Error('MARK-MESSAGE'), { $response: { statusCode: 403 } })
    const error = await leaving(raw, false)
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(everything(error)).not.toContain('MARK-')
  })

  // The same fields on an error the transport did not raise were written by whoever answered
  it.each<[string, object]>([
    ['the code of a lost connection', { code: 'ECONNRESET' }],
    ['the code of a parse error', { code: 'HPE_MARK' }],
    ['the name of a time out', { name: 'TimeoutError', code: 'MARK' }]
  ])('believes no %s on an answer', async (_name, fields) => {
    const raw = Object.assign(new Error('x'), { $metadata: { httpStatusCode: 403 } }, fields)
    const error = await leaving(raw, false)
    expect(error).toBeInstanceOf(StorageRefusedError)
    expect(everything(error)).not.toContain('MARK')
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

  it.each([
    ['an abort', { name: 'AbortError' }],
    ['a bad certificate', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }]
  ])('leaves %s as it is', async (_name, fields) => {
    const raw = Object.assign(new Error('x'), fields)
    expect(await leaving(raw)).toBe(raw)
  })

  it('keeps no bytes of a parse error whose code has a digit', async () => {
    const raw = Object.assign(new Error('x'), {
      code: 'HPE_PAUSED_H2_UPGRADE',
      rawPacket: 'MARK-PACKET'
    })
    expect(everything(await leaving(raw))).not.toContain('MARK-')
  })

  it.each(['EPERM', 'EACCES', 'EAI_FAIL'])('names no address for %s', async code => {
    const error = await leaving(Object.assign(new Error('connect MARK-HOST:9000'), { code }))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(everything(error)).not.toContain('MARK-')
  })

  it('says why in the message, which is all the readiness check keeps', async () => {
    const error = await leaving(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))
    expect(error.message).toBe('the object storage is not available (ENOTFOUND)')
  })

  it.each<[unknown, number]>([
    ['Error', 200],
    ['Unknown', 503]
  ])('does not call a refusal what is not one (%s, %i)', async (name, status) => {
    const error = await leaving(
      Object.assign(new Error('x'), { name, $metadata: { httpStatusCode: status } }),
      false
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
