import {
  Agent,
  createServer as createHttpServer,
  get,
  type IncomingMessage,
  type RequestListener
} from 'node:http'
import { type AddressInfo, createServer as createTcpServer, type Server, Socket } from 'node:net'
import { Readable } from 'node:stream'

import type { S3Client } from '@aws-sdk/client-s3'

import { StorageUnavailableError } from '@platform/core/errors'
import { StorageRequestTimeouts, type StorageTimeouts } from '@platform/core/storage'

import { cutWhenIdle } from './idle-body'
import { STORAGE_TIMEOUTS } from './storage.constants'
import { createS3Client, StorageModule } from './storage.module'
import { StorageService } from './storage.service'

jest.setTimeout(30_000)

const IDLE_MS = 300
const CAP_MS = 600
const LONG_MS = 20_000
// Three attempts of the SDK, each one cut when idle, plus the backoff between them
const BOUND_MS = 8_000

const servers: Server[] = []
const sockets: Socket[] = []
const services: StorageService[] = []

async function listen(server: Server): Promise<number> {
  servers.push(server)
  server.on('connection', (socket: Socket) => sockets.push(socket))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

// Accepts the connection, reads what is sent and never answers
const mute = (): Promise<number> => listen(createTcpServer(socket => socket.resume()))
const http = (handler: RequestListener): Promise<number> => listen(createHttpServer(handler))

function storageAt(port: number, timeouts: Partial<StorageTimeouts>): StorageService {
  const service = new StorageService(
    createS3Client({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      timeouts: { ...StorageRequestTimeouts.DEFAULTS, ...timeouts }
    }),
    'bucket',
    { ...StorageRequestTimeouts.DEFAULTS, ...timeouts }
  )
  services.push(service)
  return service
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

async function text(body: Readable | null): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of body as Readable) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

afterEach(async () => {
  for (const service of services.splice(0)) service.onApplicationShutdown()
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
})

async function refusal(run: Promise<unknown>): Promise<{ error: unknown; ms: number }> {
  const started = Date.now()
  const error = await run.then(
    () => 'answered',
    (reason: unknown) => reason
  )
  return { error, ms: Date.now() - started }
}

describe('a storage that accepts and never answers', () => {
  // The hard cap of the small operations: idle is far, so only the cap can cut them
  it.each<[string, (storage: StorageService) => Promise<unknown>]>([
    ['head', storage => storage.head('k')],
    ['delete', storage => storage.delete('k')],
    ['list', storage => storage.list('p/')],
    ['copy', storage => storage.copy('a', 'b')],
    ['stream', storage => storage.stream('k')],
    ['readStart', storage => storage.readStart('k', 10)],
    ['read', storage => storage.read('k', 10)]
  ])('cuts %s at its cap, retries included', async (_name, run) => {
    const storage = storageAt(await mute(), {
      idleMs: LONG_MS,
      operationMs: CAP_MS,
      copyMs: CAP_MS
    })
    const { error, ms } = await refusal(run(storage))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(CAP_MS * 3)
  })

  // The writes have no cap of their own (their time grows with the file): idle cuts them
  it.each<[string, (storage: StorageService) => Promise<unknown>]>([
    ['put', storage => storage.put('k', Buffer.from('x'), 'text/plain')],
    [
      'putStream',
      storage => storage.putStream('k', Readable.from([Buffer.from('x')]), 'text/plain')
    ]
  ])('cuts %s when the connection is idle', async (_name, run) => {
    const storage = storageAt(await mute(), { idleMs: IDLE_MS })
    const { error, ms } = await refusal(run(storage))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(BOUND_MS)
  })

  it('names neither the endpoint nor the bucket nor the key in the error', async () => {
    const port = await mute()
    const storage = storageAt(port, { operationMs: CAP_MS })
    const { error } = await refusal(storage.head('secret-key'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect((error as Error).cause).toBeUndefined()
    const said = `${(error as Error).message} ${JSON.stringify(error)}`
    expect(said).not.toContain(String(port))
    expect(said).not.toContain('127.0.0.1')
    expect(said).not.toContain('bucket')
    expect(said).not.toContain('secret-key')
  })

  it('gives the copy its own cap', async () => {
    const storage = storageAt(await mute(), {
      idleMs: LONG_MS,
      operationMs: LONG_MS,
      copyMs: CAP_MS
    })
    const { error, ms } = await refusal(storage.copy('a', 'b'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(CAP_MS * 3)
  })
})

describe('what the limits must not cut', () => {
  it('a download longer than every limit, while bytes keep arriving', async () => {
    const port = await http((_request, response) => {
      response.writeHead(200, { 'content-length': '8' })
      let sent = 0
      const timer = setInterval(() => {
        response.write('a')
        sent += 1
        if (sent === 8) {
          clearInterval(timer)
          response.end()
        }
      }, 200)
    })
    // 200 ms between bytes under a limit of 1 s, and 1.6 s in all, over every limit
    const storage = storageAt(port, { idleMs: 1_000, operationMs: CAP_MS })
    expect(await text(await storage.stream('k'))).toBe('aaaaaaaa')
  })

  it('a download whose reader is slow to take what has already arrived', async () => {
    const size = 4 * 1024 * 1024
    const port = await http((_request, response) => {
      response.writeHead(200, { 'content-length': String(size) })
      response.end(Buffer.alloc(size, 'a'))
    })
    const storage = storageAt(port, { idleMs: IDLE_MS, operationMs: CAP_MS })
    const body = await storage.stream('k')
    await sleep(IDLE_MS * 4)
    expect((await text(body)).length).toBe(size)
  })

  it('a write that is answered later than the cap of the small operations', async () => {
    const port = await http((request, response) => {
      request.resume()
      setTimeout(() => response.writeHead(200).end(), CAP_MS * 2)
    })
    const storage = storageAt(port, { idleMs: LONG_MS, operationMs: CAP_MS })
    await expect(storage.put('k', Buffer.from('x'), 'text/plain')).resolves.toBeUndefined()
  })
})

describe('a download that stops halfway', () => {
  const halfway = (): Promise<number> =>
    http((_request, response) => {
      response.writeHead(200, { 'content-length': '10' })
      response.write('abc')
    })

  // With an idle limit under and over the 3 s after which the SDK would arm its own timer
  it.each([IDLE_MS, 7_000])('ends in an error after %i ms with no bytes', async idleMs => {
    const storage = storageAt(await halfway(), { idleMs, operationMs: CAP_MS })
    const body = await storage.stream('k')
    const { error, ms } = await refusal(text(body))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(idleMs * 3)
  })

  it.each<[string, (storage: StorageService) => Promise<unknown>]>([
    ['read', storage => storage.read('k', 10)],
    ['readStart', storage => storage.readStart('k', 10)]
  ])('also ends %s', async (_name, run) => {
    // `read` asks for the head first, which has no body
    const port = await http((request, response) => {
      response.writeHead(200, { 'content-length': '10' })
      if (request.method === 'HEAD') return void response.end()
      response.write('abc')
    })
    const { error } = await refusal(run(storageAt(port, { idleMs: IDLE_MS, operationMs: CAP_MS })))
    expect((error as StorageUnavailableError).reason).toBe('IdleBody')
  })
})

// An answer that begins and then stops, for a request that is not a download
describe.each([IDLE_MS, 7_000])('an answer that stops after its headers (idle %i ms)', idleMs => {
  it.each<[string, (storage: StorageService) => Promise<unknown>]>([
    ['put', storage => storage.put('k', Buffer.from('x'), 'text/plain')],
    [
      'putStream',
      storage => storage.putStream('k', Readable.from([Buffer.from('x')]), 'text/plain')
    ]
  ])('ends %s in an error', async (_name, run) => {
    const port = await http((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-length': '100' })
      response.write('abc')
    })
    const { error, ms } = await refusal(run(storageAt(port, { idleMs })))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(idleMs * 3 + BOUND_MS)
  })
})

describe('what is not the store being slow to connect or silent', () => {
  it('a copy the store answers later than the idle limit, inside its own cap', async () => {
    const port = await http((request, response) => {
      request.resume()
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/xml' })
        response.end('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>')
      }, IDLE_MS * 4)
    })
    const storage = storageAt(port, { idleMs: IDLE_MS, copyMs: LONG_MS })
    await expect(storage.copy('a', 'b')).resolves.toBe(true)
  })

  it('a request that waits for a free socket longer than the limit to connect', async () => {
    const downloads: { destroy(): void }[] = []
    const port = await http((request, response) => {
      request.resume()
      if (request.method !== 'GET') return void response.writeHead(200).end()
      response.writeHead(200, { 'content-length': '10' })
      response.write('abc')
      downloads.push(response)
    })
    const storage = storageAt(port, { connectionMs: 500, idleMs: LONG_MS })
    const open = await Promise.all(
      Array.from({ length: StorageRequestTimeouts.MAX_SOCKETS }, (_, i) => storage.stream(`${i}`))
    )
    let settled = false
    const waiting = refusal(storage.put('k', Buffer.from('x'), 'text/plain')).finally(() => {
      settled = true
    })
    // Longer than every attempt cut at the limit to connect would take, backoff included
    await sleep(5_000)
    // With no bound on the sockets it would not wait at all, and the test would say nothing
    expect(settled).toBe(false)
    for (const response of downloads) response.destroy()
    for (const body of open) body?.destroy()
    expect((await waiting).error).toBe('answered')
  }, 20_000)
})

describe('a connection that is never made', () => {
  afterEach(() => jest.restoreAllMocks())

  it('is cut at the limit to connect', async () => {
    // A socket that stays connecting for good
    jest
      .spyOn(Agent.prototype, 'createConnection')
      .mockImplementation(() => Object.assign(new Socket(), { connecting: true }))
    const storage = storageAt(1, { connectionMs: IDLE_MS, idleMs: LONG_MS })
    const { error, ms } = await refusal(storage.put('k', Buffer.from('x'), 'text/plain'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(BOUND_MS)
  })
})

// What the handler of the SDK raises for a connection cut under it: its own name, and the code of the system. Given by a double: under
// jest an error of Node itself is of another realm, and the SDK wraps it
describe('the reason kept for the log', () => {
  const failing = (error: Error): StorageService =>
    new StorageService(
      { send: jest.fn().mockRejectedValue(error), destroy: jest.fn() } as unknown as S3Client,
      'bucket'
    )

  it.each([
    ['ECONNRESET', { name: 'TimeoutError', code: 'ECONNRESET' }],
    ['TimeoutError', { name: 'TimeoutError' }]
  ])('is %s, a code or a name and never the message', async (reason, shape) => {
    const error = Object.assign(new Error('read from 10.0.0.1:9000 of bucket'), shape)
    const refused = await refusal(failing(error).put('k', Buffer.from('x'), 'text/plain'))
    expect((refused.error as StorageUnavailableError).reason).toBe(reason)
  })

  it('leaves any other failure as it is', async () => {
    const error = new Error('access denied')
    const refused = await refusal(failing(error).put('k', Buffer.from('x'), 'text/plain'))
    expect(refused.error).toBe(error)
  })
})

// The SDK asks before it sends a big body (`Expect: 100-continue`) only with an agent of its own
describe('a big upload the store refuses before taking it', () => {
  it('does not send the body', async () => {
    let asked = 0
    let received = 0
    const server = createHttpServer()
    server.on('checkContinue', (request, response) => {
      asked += 1
      request.on('data', (chunk: Buffer) => (received += chunk.length))
      response.writeHead(403, { connection: 'close' }).end()
    })
    const storage = storageAt(await listen(server), {})
    const { error } = await refusal(storage.put('k', Buffer.alloc(3 * 1024 * 1024), 'text/plain'))
    await sleep(IDLE_MS)
    expect(asked).toBeGreaterThan(0)
    expect(received).toBe(0)
    expect(error).not.toBeInstanceOf(StorageUnavailableError)
  })
})

describe('a store that answers it can not (a full disk, an error of its own, too many requests)', () => {
  const answering = (status: number): Promise<number> =>
    http((request, response) => {
      request.resume()
      response.writeHead(status, { 'content-type': 'application/xml' })
      response.end(
        '<Error><Code>SecretCode</Code><Message>disk of bucket at 10.0.0.1 is full</Message></Error>'
      )
    })
  const operations: [string, (storage: StorageService) => Promise<unknown>][] = [
    ['put', storage => storage.put('k', Buffer.from('x'), 'text/plain')],
    ['putStream', storage => storage.putStream('k', Readable.from([Buffer.from('x')]), 'a/b')],
    ['copy', storage => storage.copy('a', 'b')],
    ['delete', storage => storage.delete('k')],
    ['head', storage => storage.head('k')],
    ['stream', storage => storage.stream('k')]
  ]

  describe.each([429, 500, 503, 507])('with %i', status => {
    it.each(operations)('%s says the storage is not available, by a code only', async (_n, run) => {
      const { error } = await refusal(run(storageAt(await answering(status), {})))
      expect(error).toBeInstanceOf(StorageUnavailableError)
      expect((error as StorageUnavailableError).reason).toBe(`HTTP${status}`)
      const said = `${(error as Error).message} ${(error as Error).stack} ${JSON.stringify(error)}`
      expect(said).not.toMatch(/SecretCode|10\.0\.0\.1|is full/)
      expect((error as Error).cause).toBeUndefined()
    })
  })

  // A refusal is not an outage: it must keep surfacing as the failure it is
  it.each([400, 403])('leaves a %i as it is', async status => {
    const { error } = await refusal(storageAt(await answering(status), {}).delete('k'))
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(StorageUnavailableError)
  })

  it('still answers a missing object as missing', async () => {
    const storage = storageAt(await answering(404), {})
    await expect(storage.head('k')).resolves.toBeNull()
    await expect(storage.stream('k')).resolves.toBeNull()
  })
})

const BIG = 3 * 1024 * 1024

// A big upload has its own handler, with no agent of ours: it keeps both limits
describe('a big upload', () => {
  afterEach(() => jest.restoreAllMocks())

  it('is cut at the limit to connect', async () => {
    jest
      .spyOn(Agent.prototype, 'createConnection')
      .mockImplementation(() => Object.assign(new Socket(), { connecting: true }))
    const storage = storageAt(1, { connectionMs: IDLE_MS, idleMs: LONG_MS })
    const { error, ms } = await refusal(storage.put('k', Buffer.alloc(BIG), 'text/plain'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(BOUND_MS)
  })

  it('is cut when the store says nothing', async () => {
    const storage = storageAt(await mute(), { idleMs: IDLE_MS })
    const { error, ms } = await refusal(storage.put('k', Buffer.alloc(BIG), 'text/plain'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(BOUND_MS)
  })

  it('does not change how another request that runs with it behaves', async () => {
    let bigBytes = 0
    const server = createHttpServer((request, response) => {
      request.resume()
      request.on('end', () => response.writeHead(200).end())
    })
    server.on('checkContinue', (request, response) => {
      request.on('data', (chunk: Buffer) => (bigBytes += chunk.length))
      setTimeout(() => response.writeHead(403, { connection: 'close' }).end(), IDLE_MS)
    })
    const storage = storageAt(await listen(server), {})
    const [big, small] = await Promise.all([
      refusal(storage.put('big', Buffer.alloc(BIG), 'text/plain')),
      refusal(storage.put('small', Buffer.from('x'), 'text/plain'))
    ])
    expect(small.error).toBe('answered')
    expect(big.error).not.toBe('answered')
    expect(bigBytes).toBe(0)
  })
})

// The most common way to be down. Given by a double: under jest an error of Node itself is of another realm, and the SDK wraps it
describe('a store that can not be reached', () => {
  const failing = (error: Error): StorageService =>
    new StorageService(
      { send: jest.fn().mockRejectedValue(error), destroy: jest.fn() } as unknown as S3Client,
      'bucket'
    )

  it.each([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ECONNRESET',
    'ECONNABORTED',
    'EPIPE',
    'ETIMEDOUT',
    'EADDRNOTAVAIL',
    'ENETDOWN',
    'EHOSTDOWN',
    'EPERM',
    'EACCES',
    'EAI_FAIL'
  ])('is not available on %s, and the address is not said', async code => {
    const system = Object.assign(new Error(`connect ${code} secret-host:9000`), { code })
    for (const run of [
      (storage: StorageService) => storage.head('k'),
      (storage: StorageService) => storage.put('k', Buffer.from('x'), 'text/plain'),
      (storage: StorageService) => storage.delete('k')
    ]) {
      const { error } = await refusal(run(failing(system)))
      expect(error).toBeInstanceOf(StorageUnavailableError)
      expect((error as StorageUnavailableError).reason).toBe(code)
      expect(`${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain('secret-host')
    }
  })
})

describe('what each limit covers', () => {
  // TCP is made and the handshake of TLS never ends
  it('counts the handshake of TLS in the limit to connect', async () => {
    const port = await mute()
    const timeouts = { ...StorageRequestTimeouts.DEFAULTS, connectionMs: IDLE_MS, idleMs: LONG_MS }
    const client = createS3Client({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      endpoint: `https://127.0.0.1:${port}`,
      forcePathStyle: true,
      timeouts
    })
    const storage = new StorageService(client, 'bucket', timeouts)
    services.push(storage)
    const { error, ms } = await refusal(storage.put('k', Buffer.from('x'), 'text/plain'))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(ms).toBeLessThan(BOUND_MS)
  })

  it('waits for the body of a copy that is silent after its headers, inside the cap of the copy', async () => {
    const port = await http((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-type': 'application/xml' })
      response.flushHeaders()
      setTimeout(
        () => response.end('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>'),
        IDLE_MS * 4
      )
    })
    const storage = storageAt(port, { idleMs: IDLE_MS, copyMs: LONG_MS })
    await expect(storage.copy('a', 'b')).resolves.toBe(true)
  })

  it('keeps the cut for a reader that was not listening yet', async () => {
    const port = await http((_request, response) => {
      response.writeHead(200, { 'content-length': '10' })
      response.flushHeaders()
    })
    const response = await new Promise<IncomingMessage>(resolve => {
      get(`http://127.0.0.1:${port}`, resolve).on('error', () => undefined)
    })
    cutWhenIdle(response, IDLE_MS)
    await sleep(IDLE_MS * 3)
    const { error } = await refusal(text(response))
    expect(error).toBeInstanceOf(StorageUnavailableError)
  })

  it('gives back what the body of an upload failed with, even when it is named as a time out', async () => {
    const own = Object.assign(new Error('the source was too slow'), { name: 'TimeoutError' })
    const storage = new StorageService(
      { send: jest.fn().mockResolvedValue({}), destroy: jest.fn() } as unknown as S3Client,
      'bucket'
    )
    const body = new Readable({
      read() {
        this.destroy(own)
      }
    })
    const { error } = await refusal(storage.putStream('k', body, 'a/b'))
    expect(error).toBe(own)
  })
})

// A real server that sends part of what it said and drops the connection
describe('a connection lost while the answer is being read', () => {
  const cutting = (): Promise<number> =>
    http((request, response) => {
      response.writeHead(200, { 'content-length': '10' })
      if (request.method === 'HEAD') return void response.end()
      response.write('abc', () => setTimeout(() => response.socket?.destroy(), 50))
    })

  it.each([
    ['read', (storage: StorageService) => storage.read('k', 10)],
    ['readStart', (storage: StorageService) => storage.readStart('k', 10)]
  ])('%s says the storage is not available', async (_name, run) => {
    const { error } = await refusal(run(storageAt(await cutting(), {})))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect((error as StorageUnavailableError).reason).toBe('ECONNRESET')
  })
})

describe('the module', () => {
  it('gives the service the limits it was given', () => {
    const timeouts = { connectionMs: 1, idleMs: 2, operationMs: 3, copyMs: 4 }
    const { providers } = StorageModule.forRoot({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      forcePathStyle: true,
      timeouts
    })
    expect(providers).toContainEqual({ provide: STORAGE_TIMEOUTS, useValue: timeouts })
  })
})

describe('the client of the module', () => {
  it('gives the idle socket its limit', async () => {
    const client = createS3Client({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      endpoint: `http://127.0.0.1:${await mute()}`,
      forcePathStyle: true,
      timeouts: { ...StorageRequestTimeouts.DEFAULTS, idleMs: IDLE_MS }
    })
    const storage = new StorageService(client, 'bucket')
    services.push(storage)
    await refusal(storage.put('k', Buffer.from('x'), 'text/plain'))
    const handler = client.config.requestHandler as unknown as {
      httpHandlerConfigs(): { socketTimeout?: number }
    }
    expect(handler.httpHandlerConfigs()).toMatchObject({ socketTimeout: IDLE_MS })
  })
})
