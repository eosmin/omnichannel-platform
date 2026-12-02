import * as Sentry from '@sentry/nestjs'

import { ApiRoutes } from '@platform/core/api'

import { initSentry } from './sentry'
import { safePath, scrubBreadcrumb, scrubEvent, scrubSpan } from './sentry-scrub'

// The real SDK with a transport that keeps what would have left. What is asserted is the bytes of the envelopes, not what a hook returns:
// a hook the SDK does not call passes every test of the hook.
const sent: string[] = []
const warnings: string[] = []

const STORE = '11111111-1111-4111-8111-111111111111'
const KEY = `stores/${STORE}/orders/${STORE}/${STORE}/Invoice-CLIENTFILE.pdf`
const STORE_URL = `http://storehost.internal:8333/private-bucket/${KEY}`
const QUERY = 'X-Amz-Signature=SIGNATURESECRET&q=CLIENTNAME'
const FORBIDDEN =
  /CLIENTFILE|CLIENTNAME|SIGNATURESECRET|PATHSECRET|REFERERSECRET|BODYSECRET|COOKIESECRET|private-bucket|storehost|203\.0\.113\.7|someone@example|11111111-1111/

// The lines of source around a stack frame are the code of the platform, not data: here they are this very file
const SOURCE_KEYS = new Set(['pre_context', 'context_line', 'post_context'])
const withoutSource = (envelope: string): string =>
  envelope
    .split('\n')
    .map(line =>
      line === ''
        ? line
        : JSON.stringify(
            JSON.parse(line, (key, value: unknown) => (SOURCE_KEYS.has(key) ? undefined : value))
          )
    )
    .join('\n')

const items = (type: string): string[] => sent.filter(body => body.includes(`{"type":"${type}"`))

beforeAll(async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation((...parts) => {
    warnings.push(parts.join(' '))
  })
  jest.spyOn(Math, 'random').mockReturnValue(0)
  initSentry({
    dsn: 'https://key@o1.ingest.sentry.io/1',
    environment: 'production',
    release: 'r1',
    transport: options =>
      Sentry.createTransport(options, request => {
        sent.push(
          typeof request.body === 'string'
            ? request.body
            : Buffer.from(request.body).toString('utf8')
        )
        return Promise.resolve({ statusCode: 200 })
      })
  })

  const attributes = {
    'http.request.method': 'PUT',
    'url.full': `${STORE_URL}?${QUERY}`,
    'url.path': `/private-bucket/${KEY}`,
    'url.query': QUERY,
    'aws.s3.bucket': 'private-bucket',
    'server.address': 'storehost.internal',
    'client.address': '203.0.113.7',
    'http.request.header.referer': 'https://app.test/a?token=REFERERSECRET',
    'http.request.header.x-forwarded-for': '203.0.113.7',
    'db.query.text': 'SET CLIENTNAME',
    'http.response.status_code': 207
  }
  Sentry.startSpan(
    {
      name: 'POST /api/v1/invitations/PATHSECRET/accept?q=CLIENTNAME',
      op: 'http.server',
      attributes,
      links: undefined
    },
    () => {
      Sentry.startSpan({ name: `PUT ${STORE_URL}`, op: 'http.client', attributes }, () => undefined)
      Sentry.startSpan({ name: `SET user:CLIENTNAME`, op: 'db', attributes }, () => undefined)
    }
  )

  Sentry.addBreadcrumb({
    category: 'http',
    type: 'http',
    data: { url: STORE_URL, 'url.query': QUERY, 'http.method': 'PUT', status_code: 418 }
  })
  Sentry.addBreadcrumb({ category: 'console', message: 'printed CLIENTNAME' })
  Sentry.setUser({ email: 'someone@example.test', ip_address: '203.0.113.7' })
  Sentry.setExtra('file', 'CLIENTFILE')
  Sentry.setTag('file', 'CLIENTFILE')
  Sentry.setContext('upload', { key: KEY })
  Sentry.getIsolationScope().setSDKProcessingMetadata({
    normalizedRequest: {
      method: 'POST',
      url: `https://api.test/api/v1/invitations/PATHSECRET/accept?q=CLIENTNAME`,
      query_string: 'q=CLIENTNAME',
      data: '{"name":"BODYSECRET"}',
      headers: {
        referer: 'https://app.test/a?token=REFERERSECRET',
        'content-type': 'text/kept',
        'user-agent': 'CLIENTNAME',
        cookie: 'sid=COOKIESECRET'
      },
      cookies: { sid: 'COOKIESECRET' }
    }
  })
  Sentry.captureException(new Error(`the upload to ${STORE_URL}?${QUERY} failed`))
  await Sentry.flush(5000)
  warn.mockRestore()
})

afterAll(async () => {
  await Sentry.close()
  jest.restoreAllMocks()
})

describe('what leaves for Sentry', () => {
  it('is an error and its spans, so that the absence below means something', () => {
    expect(items('event')).toHaveLength(1)
    expect(items('span').length).toBeGreaterThan(0)
  })

  it('holds no key, file name, bucket, host, address, secret or person, in any envelope', () => {
    for (const body of sent.map(withoutSource))
      expect(body.match(new RegExp(`.{0,120}(${FORBIDDEN.source}).{0,60}`))?.[0]).toBeUndefined()
  })

  it('keeps what says what happened: the method, the status and the route without its values', () => {
    const spans = items('span').join('')
    expect(spans).toContain('POST /api/v1/invitations/:id/accept')
    expect(spans).toContain('"name":"PUT"')
    expect(spans).toContain('"http.response.status_code":{"value":207')
    const event = items('event').join('')
    expect(event).toContain('"status_code":418')
    expect(event).toContain('"url":"/api/v1/invitations/:id/accept"')
    expect(event).toContain('the upload to [url] failed')
    expect(event).toContain('text/kept')
  })

  it('says the share of the traces that was kept, not that the sampler answered yes', () => {
    const bytes = sent.join('')
    expect(bytes).toContain('"sample_rate":"0.1"')
    expect(bytes).toMatch(/"sentry\.sample_rate":\{[^}]*"value":0\.1/)
    expect(bytes).not.toMatch(/"sentry\.sample_rate":\{[^}]*"value":1[,}]/)
    expect(bytes).not.toMatch(/"sample_rate":"1"/)
  })

  it('does not repeat what a caller put in its trace headers', async () => {
    const before = sent.length
    Sentry.continueTrace(
      {
        sentryTrace: `${'a'.repeat(32)}-${'b'.repeat(16)}-1`,
        baggage:
          'sentry-public_key=CLIENTNAME,sentry-user_segment=CLIENTNAME,sentry-release=CLIENTNAME'
      },
      () => Sentry.captureException(new Error('continued'))
    )
    await Sentry.flush(5000)
    const added = sent.slice(before).map(withoutSource).join('')
    expect(added).toContain('"public_key":"key"')
    expect(added).not.toContain('CLIENTNAME')
  })

  it('runs with spans streamed: in the static lifecycle the span hook is never called', () => {
    expect(Sentry.getClient()?.getOptions()).toMatchObject({ traceLifecycle: 'stream' })
  })

  it.each([
    ['a log', () => Sentry.logger.info('CLIENTNAME', { file: 'CLIENTNAME' })],
    ['a metric', () => Sentry.metrics.count('CLIENTNAME', 1, { attributes: { f: 'CLIENTNAME' } })],
    [
      'a check-in',
      () => Sentry.captureCheckIn({ monitorSlug: 'CLIENTNAME', status: 'in_progress' })
    ],
    ['feedback', () => Sentry.captureFeedback({ message: 'CLIENTNAME', name: 'CLIENTNAME' })],
    [
      'an attached file',
      () =>
        Sentry.withScope(scope => {
          scope.addAttachment({ filename: 'CLIENTNAME.txt', data: 'CLIENTNAME' })
          Sentry.captureException(new Error('with a file'))
        })
    ],
    [
      'a transaction captured by hand',
      () =>
        Sentry.captureEvent({
          type: 'transaction',
          transaction: 'CLIENTNAME',
          extra: { file: 'CLIENTNAME' }
        })
    ]
  ])('does not let %s out', async (_channel, use) => {
    const before = sent.length
    use()
    await Sentry.flush(5000)
    const added = sent.slice(before).map(withoutSource).join('')
    expect(added).not.toContain('CLIENTNAME')
    expect(added).not.toMatch(
      /"type":"(?:log|trace_metric|check_in|feedback|attachment|transaction)"/
    )
  })

  it('is cleaned by hooks the SDK calls: it never says it is ignoring one', () => {
    expect(warnings.filter(line => /ignored with/.test(line))).toEqual([])
  })
})

describe('safePath', () => {
  it('keeps the words of the routes and replaces every other segment', () => {
    expect(safePath(`https://u:p@host${ApiRoutes.customers.byId(STORE)}?q=a#b`)).toBe(
      '/customers/:id'
    )
    expect(safePath('/api/v1/orders/Maria%20Lopez/:token')).toBe('/api/v1/orders/:id/:id')
  })
})

// Past the other two guards (the data the SDK collects and the trail hook): the event hook alone has to hold
describe('an event that arrives with what the other guards should have removed', () => {
  it('keeps no header out of the list and cleans its trail again', () => {
    const event = scrubEvent({
      type: undefined,
      request: { headers: { 'x-forwarded-for': '203.0.113.7', 'content-type': 'text/kept' } },
      breadcrumbs: [
        { category: 'console', message: 'CLIENTNAME' },
        { category: 'http', data: { url: 'https://h/CLIENTNAME', status_code: 200 } }
      ]
    })
    expect(event.request?.headers).toEqual({ 'content-type': 'text/kept' })
    expect(event.breadcrumbs).toEqual([{ category: 'http', data: { status_code: 200 } }])
  })
})

describe('the text of an error', () => {
  const text = (value: string): string => {
    const event = scrubEvent({
      type: undefined,
      message: value,
      exception: { values: [{ type: 'Error', value }] }
    })
    return `${event.message} ${event.exception?.values?.[0]?.value}`
  }

  it.each([
    ['the row of a failed constraint', 'check failed. Failing row contains (a1, CLIENTNAME, x)'],
    ['the value of a data exception', 'invalid input syntax for type uuid: "CLIENTNAME"'],
    ['a storage key and its file name', `no object stores/${STORE}/orders/a/b/CLIENTNAME of x.pdf`],
    ['a token in a path', 'GET /api/v1/invitations/CLIENTNAME failed'],
    ['a secret in a query', 'GET /hook?token=CLIENTNAME failed'],
    ['a url with a user and password', 'call to https://svc:CLIENTNAME@host/x failed'],
    [
      'a long value of a data exception',
      `value "CLIENTNAME ${'9'.repeat(5000)}" is out of range for type integer`
    ],
    [
      'a quoted value with a url in it',
      'value "CLIENTNAME http://x.test" is out of range for type integer'
    ],
    ['a url with an apostrophe', "GET https://h.test/s?name=D'CLIENTNAME&phone=1 failed"],
    [
      'a token cut by the limit',
      `${'x '.repeat(1960)}token eyJhbGciOiJIUzI1NiJ9.eyJuIjoiQ0xJRU5UTkFNRSIsInN1YiI6IjEyMyJ9${'A'.repeat(200)}.c2lnbmF0dXJl`
    ],
    ['a token in a quoted path', 'GET "/api/v1/invitations/CLIENTNAME" failed'],
    ['a token in a path after a =', 'url=/api/v1/invitations/CLIENTNAME failed'],
    ['a url with a double quote', 'call https://h.test/s?q="CLIENTNAME" failed'],
    ['a url with a quote inside a name', 'call https://h.test/s?name=Juan"CLIENTNAME failed'],
    ['a quoted password', 'password="CLIENTNAME" refused'],
    ['a password in an inspected object', "{ password: 'CLIENTNAME', apiKey: 'CLIENTNAME' }"],
    ['a named header', "{ authorization: 'Token CLIENTNAME', 'x-api-key': 'CLIENTNAME' }"],
    ['a key after its name mid line', 'rejected: x-api-key: CLIENTNAME'],
    ['a client secret', 'refused client_secret: CLIENTNAME'],
    ['a bearer token', 'Authorization: Bearer CLIENTNAME12345678'],
    ['a password pair', 'refused password=CLIENTNAME access_token=CLIENTNAME']
  ])('does not hold %s', (_what, value) => {
    expect(text(value)).not.toContain('CLIENTNAME')
    expect(text(value)).not.toContain('eyJuIjoiQ0xJ')
  })

  // Only the exact message of V8 about a single mark of punctuation is kept: whatever else follows a name is taken for its value
  it.each([
    'unexpected token: CLIENTNAME',
    'Unexpected token: abc123CLIENTNAME',
    'unexpected password: CLIENTNAME',
    'got unexpected authorization: Bearer CLIENTNAME',
    'unexpected cookie: a=CLIENTNAME',
    'unexpected secret: CLIENTNAME',
    'unexpected api_key: CLIENTNAME',
    'unexpected password: } in JSON at position 3 CLIENTNAME',
    'Unexpected token: } in JSON at position 3 and CLIENTNAME',
    'Unexpected token: }CLIENTNAME in JSON at position 3',
    'Unexpected token: } in JSON at position 3, password: CLIENTNAME'
  ])('takes the value out of "%s"', written => {
    expect(text(written)).not.toContain('CLIENTNAME')
  })

  it.each([
    ['Unexpected token: } in JSON at position 3', 'Unexpected token: } in JSON at position 3'],
    ['GET "https://h.test/CLIENTNAME" failed', 'GET "[url]" failed'],
    ['GET "https://h.test/CLIENTNAME", then', 'GET "[url]", then'],
    ['GET "https://h.test/CLIENTNAME failed', 'GET "[url] failed'],
    ['GET "https://h.test/CLIENTNAME\' failed', 'GET "[url] failed']
  ])('says of %s what it can', (written, said) => {
    expect(text(written)).toBe(`${said} ${said}`)
  })

  it('keeps the exception for the word token alone', () => {
    expect(text('unexpected password: } in JSON at position 3')).toContain('password: [redacted]')
  })

  it('keeps nothing past its first four thousand characters', () => {
    expect(text(`${'x '.repeat(2100)}CLIENTNAME`)).not.toContain('CLIENTNAME')
  })

  it('cleans the query of a word that holds no path', () => {
    expect(text('GET hook?otp=CLIENTNAME failed')).not.toContain('CLIENTNAME')
  })

  it('is cut, so that no pattern runs over a huge one', () => {
    expect(text(`${'a.'.repeat(1_000_000)}CLIENTNAME`)).not.toContain('CLIENTNAME')
  })

  it('does not fail on null where a shape was expected', () => {
    const event = {
      request: { url: '/x?token=CLIENTNAME', headers: null },
      breadcrumbs: [{ category: 'http', data: null }],
      contexts: { trace: null }
    }
    const scrubbed = scrubEvent(event as never)
    expect(scrubbed.request).toEqual({ url: '/:id' })
    expect(JSON.stringify(scrubbed)).not.toContain('CLIENTNAME')
  })
})

describe('what ties a report to a store and a log line', () => {
  const ID = '99999999-9999-4999-8999-999999999999'

  it('keeps our ids, the method, the route and the cause chain', () => {
    const scrubbed = scrubEvent({
      type: undefined,
      user: { id: ID, email: 'a@b.test' },
      tags: { store_id: ID, file: 'CLIENTNAME' },
      contexts: {
        request: { method: 'GET', url: '/customers/CLIENTNAME', correlationId: ID }
      },
      exception: {
        values: [{ mechanism: { type: 'chained', exception_id: 1, parent_id: 0, source: 'cause' } }]
      }
    })
    expect(scrubbed.user).toEqual({ id: ID })
    expect(scrubbed.tags).toEqual({ store_id: ID })
    expect(scrubbed.contexts?.['request']).toEqual({
      method: 'GET',
      url: '/customers/:id',
      correlationId: ID
    })
    expect(scrubbed.exception?.values?.[0]?.mechanism).toEqual({
      type: 'chained',
      exception_id: 1,
      parent_id: 0,
      source: 'cause'
    })
  })

  it('drops what only calls itself an id', () => {
    const scrubbed = scrubEvent({
      type: undefined,
      user: { id: 'CLIENTNAME' },
      tags: { store_id: 'CLIENTNAME' },
      contexts: { request: { correlationId: 'CLIENTNAME', method: 'CLIENTNAME x' } }
    })
    expect(JSON.stringify(scrubbed)).not.toContain('CLIENTNAME')
  })
})

describe('the name of a span of the framework', () => {
  const named = (name: string, origin: string): string =>
    scrubSpan({
      name,
      attributes: { 'sentry.op': { value: 'function' }, 'sentry.origin': { value: origin } }
    } as never).name

  it('is its class and method, and nothing else is', () => {
    expect(named('OrdersController.list', 'auto.http.nestjs')).toBe('OrdersController.list')
    expect(named('GET /CLIENTNAME', 'auto.http.nestjs')).toBe('function')
    expect(named('OrdersController.list', 'auto.other')).toBe('function')
  })
})

describe('a hook that cannot read what it is given', () => {
  const broken = (): never => {
    throw new Error('unreadable')
  }

  it('sends a span with nothing, never the span as it was', () => {
    const span = {
      name: 'GET /CLIENTNAME',
      attributes: new Proxy({ 'url.full': 'CLIENTNAME' }, { get: broken, ownKeys: broken })
    }
    expect(scrubSpan(span as never)).toMatchObject({ name: 'span', attributes: {} })
  })

  it('sends a span with nothing when its attributes cannot even be read', () => {
    let kept: unknown = null
    const span = {
      name: 'GET /CLIENTNAME',
      get attributes(): unknown {
        if (kept === null) return broken()
        return kept
      },
      set attributes(value: unknown) {
        kept = value
      }
    }
    expect(scrubSpan(span as never)).toMatchObject({ name: 'span', attributes: {} })
  })

  it('sends only the fact of an error', () => {
    const event = {
      event_id: 'e1',
      message: 'CLIENTNAME',
      get request(): never {
        return broken()
      }
    }
    expect(JSON.stringify(scrubEvent(event as never))).not.toContain('CLIENTNAME')
  })

  it('keeps no trail that is not a call over http', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull()
    expect(scrubBreadcrumb({ message: 'x' })).toBeNull()
  })
})
