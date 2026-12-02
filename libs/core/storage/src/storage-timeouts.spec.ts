import { createServer as createHttpServer, type RequestListener } from 'node:http'
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server,
  type Socket
} from 'node:net'
import { Readable } from 'node:stream'

import { StorageUnavailableError } from '@platform/core/errors'
import { StorageRequestTimeouts, type StorageTimeouts } from '@platform/core/storage'

import { createS3Client } from './storage.module'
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
      }, IDLE_MS / 2)
    })
    const storage = storageAt(port, { idleMs: IDLE_MS, operationMs: CAP_MS })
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

  it('also ends read and readStart', async () => {
    const storage = storageAt(await halfway(), { idleMs: IDLE_MS, operationMs: CAP_MS })
    const { error } = await refusal(storage.readStart('k', 10))
    expect(error).toBeInstanceOf(StorageUnavailableError)
  })
})

describe('the client of the module', () => {
  it('gives the connection and the idle socket their limits and says how many attempts', async () => {
    const client = createS3Client({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      endpoint: `http://127.0.0.1:${await mute()}`,
      forcePathStyle: true,
      timeouts: { ...StorageRequestTimeouts.DEFAULTS, connectionMs: 1234, idleMs: IDLE_MS }
    })
    const storage = new StorageService(client, 'bucket')
    services.push(storage)
    await refusal(storage.put('k', Buffer.from('x'), 'text/plain'))
    const handler = client.config.requestHandler as unknown as {
      httpHandlerConfigs(): { connectionTimeout?: number; socketTimeout?: number }
    }
    expect(handler.httpHandlerConfigs()).toMatchObject({
      connectionTimeout: 1234,
      socketTimeout: IDLE_MS
    })
    expect(await client.config.maxAttempts()).toBe(StorageRequestTimeouts.MAX_ATTEMPTS)
  })
})
