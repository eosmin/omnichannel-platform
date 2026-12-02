import { EventEmitter } from 'node:events'
import { type OutgoingHttpHeaders, request as httpRequest } from 'node:http'

import { Body, Controller, type INestApplication, Post } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { RequestHandler } from 'express'

import { API_PREFIX, PluginApiRoutes } from '@platform/core/api'
import { RETRY_AFTER_METADATA_KEY } from '@platform/core/auth'
import { PLUGIN_API_KEY_TOKEN_PREFIX, RemoteChannelApiLimits } from '@platform/core/domain'
import { ErrorCodes, HttpStatusCodes } from '@platform/core/errors'
import { LoggerModule } from '@platform/core/logger'
import { MetricsModule, OPEN_METRICS_ACCESS } from '@platform/core/metrics-module'

import { configureHttpApp } from './configure-http-app'
import { HttpErrorsModule } from './http-errors.module'
import { pluginEventsBodyParser } from './plugin-events-body-parser'
import { PluginKeyProbeLimiter } from './throttler/plugin-key-probe-limiter'

// What the route sees of the body: how big it was and that it arrived parsed
@Controller()
class EchoController {
  @Post(PluginApiRoutes.channel.events.slice(1))
  events(@Body() body: { events?: unknown[] } | undefined): { count: number } {
    return { count: body?.events?.length ?? -1 }
  }

  @Post('other')
  other(@Body() body: { events?: unknown[] } | undefined): { count: number } {
    return { count: body?.events?.length ?? -1 }
  }
}

const KEY = `Bearer ${PLUGIN_API_KEY_TOKEN_PREFIX}abc`
// A batch of this many bytes, of which the text is most
const batchOf = (bytes: number): string => JSON.stringify({ events: [{ text: 'x'.repeat(bytes) }] })

// The one route of the api that reads more than 100 KB, and only for a caller that carries a plugin key (TDD_10 §6.7.5)
describe('the body parser of POST /plugin-api/channel/events', () => {
  let app: INestApplication
  let url: string

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot({ level: 'fatal', pretty: false }),
        MetricsModule.forRoot(OPEN_METRICS_ACCESS),
        HttpErrorsModule
      ],
      controllers: [EchoController]
    }).compile()
    app = module.createNestApplication({ bufferLogs: true, rawBody: true })
    await configureHttpApp(app)
    await app.listen(0)
    url = await app.getUrl()
  })
  afterAll(() => app.close())

  const post = (
    path: string,
    body: string,
    headers: Record<string, string> = {}
  ): Promise<Response> =>
    fetch(`${url}${API_PREFIX}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body
    })
  const events = (body: string, headers: Record<string, string> = { authorization: KEY }) =>
    post(PluginApiRoutes.channel.events, body, headers)

  it('reads a body past 100 KB and up to 1 MiB from a caller that carries a plugin key', async () => {
    const response = await events(batchOf(300 * 1024))

    expect(response.status).toBe(HttpStatusCodes.CREATED)
    expect(await response.json()).toEqual({ count: 1 })
  })

  // A call to the events route whose body never ends: only the bytes of `sent` go out. The parser answers a 413 and then destroys the
  // request, so a client still writing gets `EPIPE` instead of the answer (it did with `fetch`). Here nothing is left to write when the
  // answer arrives: the caller sends no byte more than the server reads before it refuses.
  const refusalOf = (
    headers: OutgoingHttpHeaders,
    sent: Buffer
  ): Promise<{ status: number | undefined; code: string }> =>
    new Promise((resolve, reject) => {
      const call = httpRequest(
        `${url}${API_PREFIX}${PluginApiRoutes.channel.events}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: KEY, ...headers }
        },
        response => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('error', reject)
          response.on('end', () => {
            call.destroy()
            const raw = Buffer.concat(chunks).toString('utf8')
            try {
              const body = JSON.parse(raw) as { error: { code: string } }
              resolve({ status: response.statusCode, code: body.error.code })
            } catch {
              reject(new Error(`not an error of the api: ${response.statusCode} ${raw}`))
            }
          })
        }
      )
      call.on('error', reject)
      // A parser that never refuses would leave the call open, and the app could not close
      call.setTimeout(3000, () => call.destroy(new Error('no answer to the call')))
      call.flushHeaders()
      if (sent.length === 0) return
      // Written by hand, as a chunk that announces one byte more than it holds: `write` would add the end of the chunk after the byte
      // that makes the parser refuse, and a byte left unread resets the connection
      call.once('socket', socket => {
        process.nextTick(() => {
          socket.write(`${(sent.length + 1).toString(16)}\r\n`)
          socket.write(sent)
        })
      })
    })
  const PAST_THE_LIMIT = RemoteChannelApiLimits.EVENTS_BODY_MAX_BYTES + 1
  const tooLarge = {
    status: HttpStatusCodes.PAYLOAD_TOO_LARGE,
    code: ErrorCodes.PAYLOAD_TOO_LARGE
  }

  it('refuses with 413 a body that declares more than 1 MiB, before a byte of it is sent', async () => {
    const answer = await refusalOf({ 'content-length': PAST_THE_LIMIT }, Buffer.alloc(0))

    expect(answer).toEqual(tooLarge)
  })

  it('refuses with 413 a body past 1 MiB that is sent in chunks with no length declared', async () => {
    const answer = await refusalOf(
      { 'transfer-encoding': 'chunked' },
      Buffer.alloc(PAST_THE_LIMIT, 'x')
    )

    expect(answer).toEqual(tooLarge)
  })

  it('keeps the 100 KB for a caller with no key, or a header that is not a plugin key', async () => {
    const withoutKey: Record<string, string>[] = [
      {},
      { authorization: 'Bearer eyJhbGciOi' },
      { authorization: KEY.slice(0, 6) }
    ]
    for (const headers of withoutKey) {
      const response = await events(batchOf(300 * 1024), headers)

      expect(response.status).toBe(HttpStatusCodes.PAYLOAD_TOO_LARGE)
    }
  })

  it('keeps the 100 KB on every other route, key or not', async () => {
    const response = await post('/other', batchOf(300 * 1024), { authorization: KEY })

    expect(response.status).toBe(HttpStatusCodes.PAYLOAD_TOO_LARGE)
  })

  it('leaves a small body, and a body that is not JSON, to the parser of every route', async () => {
    expect((await events(batchOf(10))).status).toBe(HttpStatusCodes.CREATED)
    const notJson = await events('{"events":', { authorization: KEY })
    expect(notJson.status).toBe(HttpStatusCodes.BAD_REQUEST)
    const text = await events(batchOf(300 * 1024), {
      authorization: KEY,
      'content-type': 'text/plain'
    })
    // Not parsed by anybody: the route sees no events, and the big body was not read
    expect(await text.json()).toEqual({ count: -1 })
  })

  it('refuses a body that is a scalar, as Nest does', async () => {
    expect((await events('"events"')).status).toBe(HttpStatusCodes.BAD_REQUEST)
  })
})

// Step 7.3, PR S3: the limit of the keys that failed is asked before a byte of the large body is read
describe('the body parser of POST /plugin-api/channel/events with the limit of the failed keys', () => {
  let app: INestApplication
  let url: string
  const waitFor = jest.fn<Promise<number>, [string]>()

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot({ level: 'fatal', pretty: false }),
        MetricsModule.forRoot(OPEN_METRICS_ACCESS),
        HttpErrorsModule
      ],
      controllers: [EchoController],
      providers: [{ provide: PluginKeyProbeLimiter, useValue: { retryAfter: waitFor } }]
    }).compile()
    app = module.createNestApplication({ bufferLogs: true, rawBody: true })
    await configureHttpApp(app)
    await app.listen(0)
    url = await app.getUrl()
  })
  afterAll(() => app.close())
  beforeEach(() => waitFor.mockReset().mockResolvedValue(0))

  const events = (body: string): Promise<Response> =>
    fetch(`${url}${API_PREFIX}${PluginApiRoutes.channel.events}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: KEY },
      body
    })

  it('reads the large body for an address that is free', async () => {
    const response = await events(batchOf(300 * 1024))

    expect(response.status).toBe(HttpStatusCodes.CREATED)
    expect(waitFor).toHaveBeenCalledTimes(1)
  })

  it('answers 429 with the time to wait, and never a 413 for a good batch, when the address has to wait', async () => {
    waitFor.mockResolvedValue(30)

    const response = await events(batchOf(300 * 1024))

    expect(response.status).toBe(HttpStatusCodes.TOO_MANY_REQUESTS)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      ErrorCodes.RATE_LIMIT_EXCEEDED
    )
  })

  it('does not ask the limit when no large read would happen (no key, or not JSON)', async () => {
    await fetch(`${url}${API_PREFIX}${PluginApiRoutes.channel.events}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: batchOf(10)
    })
    await fetch(`${url}${API_PREFIX}${PluginApiRoutes.channel.events}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', authorization: KEY },
      body: 'x'
    })

    expect(waitFor).not.toHaveBeenCalled()
  })

  it('does not ask the limit for any other route', async () => {
    await fetch(`${url}${API_PREFIX}/other`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: KEY },
      body: batchOf(10)
    })

    expect(waitFor).not.toHaveBeenCalled()
  })

  it('goes on and reads when the limit cannot answer', async () => {
    waitFor.mockRejectedValue(new Error('down'))

    expect((await events(batchOf(10))).status).toBe(HttpStatusCodes.CREATED)
  })
})

// The reads in flight of one address, with requests whose body never ends so that they stay in flight
describe('the large reads of one address in flight', () => {
  const cap = RemoteChannelApiLimits.EVENTS_CONCURRENT_READS_PER_ADDRESS

  function call(
    handler: RequestHandler,
    ip: string | undefined
  ): { next: jest.Mock; request: EventEmitter; response: EventEmitter } {
    const request = Object.assign(new EventEmitter(), {
      method: 'POST',
      path: `${API_PREFIX}${PluginApiRoutes.channel.events}`,
      ip,
      headers: { authorization: KEY, 'content-type': 'application/json' },
      pause: jest.fn(),
      destroy: jest.fn()
    })
    const response = Object.assign(new EventEmitter(), { setHeader: jest.fn() })
    const next = jest.fn()
    handler(request as never, response as never, next)
    return { next, request, response }
  }
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
  // A read that is in flight has not called next yet; a refusal has, at once, with the 429
  const refused = (next: jest.Mock): boolean => {
    const calls = next.mock.calls as unknown[][]
    const answer = calls[0]?.[0] as { statusCode?: number } | undefined
    return calls.length === 1 && answer?.statusCode === HttpStatusCodes.TOO_MANY_REQUESTS
  }

  it('refuses the read past the cap of an address with a 429 and gives the place back when a response closes', () => {
    const handler = pluginEventsBodyParser()
    const inFlight = Array.from({ length: cap }, () => call(handler, '203.0.113.7'))
    expect(inFlight.every(({ next }) => next.mock.calls.length === 0)).toBe(true)

    expect(refused(call(handler, '203.0.113.7').next)).toBe(true)

    inFlight[0]?.response.emit('close')
    expect(call(handler, '203.0.113.7').next.mock.calls.length).toBe(0)
  })

  it('takes no place for a client that went away while the limit was being asked, so the aborts never fill the cap', async () => {
    const waits: Array<(seconds: number) => void> = []
    const handler = pluginEventsBodyParser({
      retryAfter: () => new Promise<number>(resolve => waits.push(resolve))
    })

    // As many aborts as the cap, each gone before the limit answers
    const aborted = Array.from({ length: cap }, () => {
      const started = call(handler, '203.0.113.7')
      // The client goes away while the limit is being asked: the response closes, and the place it took is given back
      Object.assign(started.response, { destroyed: true })
      started.response.emit('close')
      return started
    })
    for (const resolve of waits) resolve(0)
    await new Promise(resolve => setImmediate(resolve))
    expect(aborted.every(({ next }) => next.mock.calls.length === 0)).toBe(true)

    // The address still reads: no place was left taken
    const fresh = call(handler, '203.0.113.7')
    waits[waits.length - 1]?.(0)
    await new Promise(resolve => setImmediate(resolve))
    expect(refused(fresh.next)).toBe(false)
  })

  it('gives the place back when the body has been read, not when the response closes: the handler runs after', async () => {
    const handler = pluginEventsBodyParser()
    const reads = Array.from({ length: cap }, () => call(handler, '203.0.113.7'))
    expect(refused(call(handler, '203.0.113.7').next)).toBe(true)

    // The first body is in: its handler may run for long, but the address has a place again
    reads[0]?.request.emit('end')
    await tick()
    expect(reads[0]?.next).toHaveBeenCalledWith()

    const ninth = call(handler, '203.0.113.7')
    expect(ninth.next.mock.calls.length).toBe(0)
  })

  it('gives each place back once: a close after the end, or an error, never takes the count below or leaves it stuck', async () => {
    const handler = pluginEventsBodyParser()
    const reads = Array.from({ length: cap }, () => call(handler, '203.0.113.7'))

    // One read ends and its response closes afterwards: one place back, not two
    reads[0]?.request.emit('end')
    await tick()
    reads[0]?.response.emit('close')
    reads[0]?.response.emit('close')
    expect(call(handler, '203.0.113.7').next.mock.calls.length).toBe(0)
    expect(refused(call(handler, '203.0.113.7').next)).toBe(true)

    // A read that fails gives its place back too
    reads[1]?.request.emit('error', new Error('socket hang up'))
    await tick()
    expect(reads[1]?.next).toHaveBeenCalledTimes(1)
    expect(call(handler, '203.0.113.7').next.mock.calls.length).toBe(0)
    expect(refused(call(handler, '203.0.113.7').next)).toBe(true)
  })

  it('gives the place back when the limit makes the address wait', async () => {
    const handler = pluginEventsBodyParser({ retryAfter: () => Promise.resolve(20) })
    // One after another, each after the limiter has answered the one before: a place that was not given back would be taken for
    // good, and the calls past the cap would be refused by the cap
    const waiting: Array<ReturnType<typeof call>> = []
    for (let i = 0; i < cap + 2; i += 1) {
      waiting.push(call(handler, '203.0.113.7'))
      await tick()
    }

    // Every one was answered 429 with the wait of the limiter, 20 seconds (the cap would have said 1): had a refused call kept
    // its place, the ones past the cap would have been refused by the cap and not by the wait
    const waits = waiting.map(({ next }) => {
      const calls = next.mock.calls as unknown[][]
      const answer = calls[0]?.[0] as { statusCode?: number; metadata?: Record<string, unknown> }
      return [calls.length, answer.statusCode, answer.metadata?.[RETRY_AFTER_METADATA_KEY]]
    })
    expect(waits).toEqual(waiting.map(() => [1, HttpStatusCodes.TOO_MANY_REQUESTS, 20]))
  })

  it('counts each address on its own, and none for a call with no address', () => {
    const handler = pluginEventsBodyParser()
    for (let i = 0; i < cap; i += 1) call(handler, '203.0.113.7')

    expect(call(handler, '198.51.100.9').next.mock.calls.length).toBe(0)
    for (let i = 0; i < cap + 2; i += 1) {
      expect(call(handler, undefined).next.mock.calls.length).toBe(0)
    }
  })
})
