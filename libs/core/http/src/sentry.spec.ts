import * as Sentry from '@sentry/nestjs'

import { initSentry, SENTRY_IGNORED_ERRORS, TRACES_SAMPLE_RATE } from './sentry'
import { scrubBreadcrumb, scrubEvent, scrubSpan } from './sentry-scrub'

jest.mock('@sentry/nestjs', () => ({ init: jest.fn(), makeNodeTransport: jest.fn() }))

const DSN = 'https://key@o1.ingest.sentry.io/1'

const options = () => jest.mocked(Sentry.init).mock.calls[0]?.[0]

describe('initSentry', () => {
  beforeEach(() => jest.mocked(Sentry.init).mockClear())

  it('stays off without a DSN, and anywhere that is not a deployed environment', () => {
    expect(initSentry({ dsn: undefined, environment: 'production', release: undefined })).toBe(
      false
    )
    for (const environment of ['development', 'test']) {
      expect(initSentry({ dsn: DSN, environment, release: undefined })).toBe(false)
    }
    expect(Sentry.init).not.toHaveBeenCalled()
  })

  it('starts with a DSN outside development, with the three hooks and ignoring business errors', () => {
    expect(initSentry({ dsn: DSN, environment: 'production', release: 'abc123' })).toBe(true)
    expect(options()).toMatchObject({
      dsn: DSN,
      environment: 'production',
      release: 'abc123',
      beforeSend: scrubEvent,
      tracePropagationTargets: [],
      traceLifecycle: 'stream',
      beforeSendSpan: scrubSpan,
      beforeBreadcrumb: scrubBreadcrumb,
      ignoreErrors: [...SENTRY_IGNORED_ERRORS],
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpBodies: [],
        urlQueryParams: false,
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false
      }
    })
  })

  it('leaves the release out when there is none', () => {
    initSentry({ dsn: DSN, environment: 'staging', release: undefined })
    expect(options()).not.toHaveProperty('release')
  })

  it('lets no log and no metric be built', () => {
    initSentry({ dsn: DSN, environment: 'production', release: undefined })
    const hooks = options() as { beforeSendLog: () => unknown; beforeSendMetric: () => unknown }
    expect(hooks.beforeSendLog()).toBeNull()
    expect(hooks.beforeSendMetric()).toBeNull()
  })

  // The production path, with no transport of a spec: what wraps the one of the SDK
  it('sends through the transport of the SDK only the kinds of item it can clean', async () => {
    const send = jest.fn(() => Promise.resolve({ statusCode: 200 }))
    const flush = jest.fn(() => Promise.resolve(false))
    jest.mocked(Sentry.makeNodeTransport).mockReturnValue({ send, flush })
    initSentry({ dsn: DSN, environment: 'production', release: undefined })
    const transport = options()?.transport?.({} as never)
    const items = [
      'event',
      'span',
      'client_report',
      'session',
      'sessions',
      'attachment',
      'check_in',
      'transaction'
    ].map(type => [{ type }, {}])

    await transport?.send([{}, items] as never)
    expect(send).toHaveBeenCalledWith([{}, items.slice(0, 3)])

    // An item called "event" whose payload says another type never passed by `beforeSend`
    for (const type of ['event', '', 'replay_event', 'default']) {
      send.mockClear()
      await transport?.send([{}, [[{ type: 'event' }, { type, extra: { a: 'x' } }]]] as never)
      expect(send).not.toHaveBeenCalled()
    }

    send.mockClear()
    await transport?.send([{}, items.slice(3)] as never)
    expect(send).not.toHaveBeenCalled()

    await expect(transport?.flush(7)).resolves.toBe(false)
    expect(flush).toHaveBeenCalledWith(7)
  })

  it('samples by its own draw, whatever the caller says its trace was', () => {
    initSentry({ dsn: DSN, environment: 'production', release: undefined })
    const sampler = options()?.tracesSampler as (context: object) => number
    const draw = jest.spyOn(Math, 'random')
    draw.mockReturnValue(TRACES_SAMPLE_RATE)
    expect(sampler({ parentSampled: true, parentSampleRate: 1 })).toBe(0)
    draw.mockReturnValue(TRACES_SAMPLE_RATE / 2)
    expect(sampler({ parentSampled: false })).toBe(1)
    draw.mockRestore()
  })

  it('does not report the business errors that are already logged', () => {
    expect(SENTRY_IGNORED_ERRORS).toContain('PlatformException')
  })
})
