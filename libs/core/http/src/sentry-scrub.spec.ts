import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { SENT_ITEMS } from './sentry'
import { scrubBreadcrumb, scrubEvent, scrubSpan } from './sentry-scrub'

// Rejected by every shape a field may have, so that a field that is copied instead of checked shows it
const MARK = 'q=<MARK>'
const HEX32 = 'a'.repeat(32)
const HEX16 = 'b'.repeat(16)

// Every field of an error event that is not the text of the error, each with the mark and with a key nobody listed
const hostile = (): Record<string, unknown> => ({
  event_id: MARK,
  timestamp: MARK,
  logger: MARK,
  level: MARK,
  platform: MARK,
  server_name: MARK,
  fingerprint: [MARK],
  extra: { a: MARK },
  transaction: MARK,
  transaction_info: { source: MARK, other: MARK },
  request: {
    method: MARK,
    data: MARK,
    query_string: MARK,
    cookies: { a: MARK },
    headers: { 'content-type': MARK, 'content-length': MARK, 'user-agent': MARK, other: MARK }
  },
  contexts: {
    runtime: { name: MARK, other: 'MARK' },
    os: { name: MARK, other: 'MARK' },
    app: { app_memory: MARK, other: 'MARK' },
    device: { arch: MARK, other: 'MARK' },
    culture: { locale: MARK, other: 'MARK' },
    cloud_resource: { 'cloud.region': MARK, other: 'MARK' },
    response: { a: MARK },
    trace: {
      trace_id: MARK,
      span_id: MARK,
      parent_span_id: MARK,
      op: MARK,
      status: MARK,
      origin: MARK,
      other: MARK,
      data: { 'url.full': MARK }
    }
  },
  exception: {
    other: MARK,
    values: [
      {
        type: MARK,
        module: MARK,
        thread_id: MARK,
        other: MARK,
        mechanism: {
          type: MARK,
          source: MARK,
          exception_id: MARK,
          parent_id: MARK,
          handled: MARK,
          synthetic: MARK,
          data: { a: MARK }
        },
        stacktrace: {
          other: MARK,
          registers: { a: MARK },
          frames: [
            {
              lineno: MARK,
              colno: MARK,
              in_app: MARK,
              vars: { a: MARK },
              other: MARK,
              debug_id: MARK,
              instruction_addr: MARK,
              addr_mode: MARK
            }
          ]
        }
      }
    ]
  },
  breadcrumbs: [
    {
      category: 'http',
      type: MARK,
      level: MARK,
      timestamp: MARK,
      message: MARK,
      data: {
        method: MARK,
        'http.method': MARK,
        'http.request.method': MARK,
        status_code: MARK,
        'http.response.status_code': MARK,
        url: MARK,
        other: MARK
      }
    }
  ]
})

describe('every field of an error event', () => {
  it('is checked or left behind, never copied', () => {
    expect(JSON.stringify(scrubEvent(hostile() as never))).not.toContain('MARK')
  })

  it.each([
    ['a method and a url', 'GET /customers/MARK?q=MARK'],
    ['a path', '/customers/MARK'],
    ['a sentence', 'sent MARK to somebody']
  ])('cleans a transaction that is %s', (_what, transaction) => {
    const event = scrubEvent({ type: undefined, transaction })
    expect(JSON.stringify(event)).not.toContain('MARK')
  })

  it('keeps the values that have the shape of theirs', () => {
    const kept = {
      event_id: HEX32,
      level: 'error',
      platform: 'node',
      transaction: 'OrdersController.list',
      transaction_info: { source: 'route' },
      request: {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data', 'content-length': '12' }
      },
      contexts: {
        runtime: { name: 'node', version: 'v24.1.0' },
        device: { cpu_description: 'Apple M2 Pro', processor_count: 12 },
        trace: {
          trace_id: HEX32,
          span_id: HEX16,
          op: 'http.server',
          status: 'internal_error',
          origin: 'auto.http.node',
          data: {}
        }
      },
      exception: {
        values: [
          {
            type: 'PrismaClientKnownRequestError',
            mechanism: { type: 'auto.http.nestjs.global_filter', handled: false },
            stacktrace: {
              frames: [
                {
                  filename: '/app/main.js',
                  function: 'new Promise',
                  lineno: 3,
                  colno: 4,
                  in_app: true,
                  context_line: 'throw error'
                }
              ]
            }
          }
        ]
      },
      breadcrumbs: [
        {
          category: 'http',
          type: 'http',
          level: 'info',
          timestamp: 1,
          data: { method: 'GET', status_code: 200 }
        }
      ]
    }
    expect(scrubEvent(structuredClone(kept) as never)).toMatchObject(kept)
  })

  it('drops the parameters of a content type, which can name a file', () => {
    const event = scrubEvent({
      type: undefined,
      request: { headers: { 'content-type': 'application/pdf; name="MARK.pdf"' } }
    })
    expect(event.request?.headers).toEqual({ 'content-type': 'application/pdf' })
  })

  it('keeps no person and no link of a span', () => {
    const span = {
      name: 'x',
      links: [{ attributes: { a: MARK } }],
      attributes: { 'user.id': MARK, 'user.email': MARK, 'user.ip_address': MARK }
    }
    const kept = scrubSpan(span as never)
    expect(JSON.stringify(kept)).not.toContain('MARK')
    expect(kept).not.toHaveProperty('links')
  })

  it.each(['process MARK of somebody', 'send MARK', 'process a/MARK'])(
    'does not take %s for the name of a queue',
    name => {
      const attributes = {
        'sentry.op': { value: 'queue.process' },
        'sentry.origin': { value: 'auto.queue.nestjs.bullmq' }
      }
      expect(scrubSpan({ name, attributes } as never).name).toBe('queue.process')
    }
  )

  it('keeps no op and no origin that is a sentence', () => {
    const attributes = { 'sentry.op': { value: MARK }, 'sentry.origin': MARK }
    expect(scrubSpan({ name: 'x', attributes } as never).attributes).toEqual({})
  })

  it('keeps the queue of a job and the model of a processor', () => {
    const span = {
      name: 'process outbound-messages',
      attributes: {
        'sentry.op': { value: 'queue.process' },
        'sentry.origin': { value: 'auto.queue.nestjs.bullmq' }
      }
    }
    expect(scrubSpan(span as never).name).toBe('process outbound-messages')
    const device = { cpu_description: 'Intel(R) Xeon(R) CPU @ 2.20GHz' }
    expect(scrubEvent({ type: undefined, contexts: { device } }).contexts?.['device']).toEqual(
      device
    )
  })

  it('lets a span of an unknown op say nothing', () => {
    const span = { name: 'x', attributes: { 'sentry.op': { value: MARK } } }
    expect(scrubSpan(span as never).name).toBe('span')
    expect(scrubBreadcrumb({ category: MARK })).toBeNull()
  })
})

// A new version of the SDK that adds a kind of item shows up here, and somebody decides whether it leaves
describe('the kinds of item the installed SDK can send', () => {
  it('are these, and only three leave', () => {
    const from = (name: string, base: string): string =>
      dirname(require.resolve(name, { paths: [base] }))
    const core = from('@sentry/core', from('@sentry/node', from('@sentry/nestjs', __dirname)))
    const types = join(core.slice(0, core.lastIndexOf('build')), 'build/types/types/envelope.d.ts')
    const declared = /EnvelopeItemType = ([^;]+);/.exec(readFileSync(types, 'utf8'))?.[1]
    expect(declared?.split('|').map(kind => kind.trim().replaceAll("'", ''))).toEqual([
      'client_report',
      'user_report',
      'feedback',
      'session',
      'sessions',
      'transaction',
      'attachment',
      'event',
      'profile',
      'profile_chunk',
      'replay_event',
      'replay_recording',
      'check_in',
      'span',
      'log',
      'metric',
      'trace_metric',
      'raw_security'
    ])
    expect([...SENT_ITEMS]).toEqual(['event', 'span', 'client_report'])
  })
})
