import * as Sentry from '@sentry/nestjs'

import { initSentry } from './sentry'

// Every variable the SDK reads by itself that could change what leaves, or where to. A file of its own: the SDK is started once, with them set
const HOSTILE: Record<string, string> = {
  SENTRY_SPOTLIGHT: '1',
  SENTRY_DEBUG: '1',
  SENTRY_TRACES_SAMPLE_RATE: '1',
  SENTRY_TRACE_LIFECYCLE: 'static',
  SENTRY_ENVIRONMENT: 'CLIENTNAME',
  SENTRY_TRACE: `${'a'.repeat(32)}-${'b'.repeat(16)}-1`,
  SENTRY_BAGGAGE: 'sentry-public_key=CLIENTNAME,sentry-user_segment=CLIENTNAME'
}

const sent: string[] = []

beforeAll(async () => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', ...HOSTILE })
  initSentry({
    dsn: 'https://key@o1.ingest.sentry.io/1',
    environment: 'production',
    release: 'r1',
    transport: options =>
      Sentry.createTransport(options, request => {
        sent.push(Buffer.from(request.body).toString('utf8').split('\n', 1)[0] ?? '')
        return Promise.resolve({ statusCode: 200 })
      })
  })
  Sentry.captureException(new Error('under a hostile environment'))
  await Sentry.flush(5000)
})

afterAll(async () => {
  await Sentry.close()
  jest.restoreAllMocks()
})

describe('initSentry in an environment that asks for more', () => {
  it('starts no sidecar integration, which would read every envelope before the gate', () => {
    const options = Sentry.getClient()?.getOptions()
    expect(options?.integrations.map(integration => integration.name)).not.toContain('Spotlight')
    expect(options).toMatchObject({ spotlight: false, debug: false })
  })

  it('keeps the spans streamed, the environment it was given and its own envelope header', () => {
    expect(Sentry.getClient()?.getOptions()).toMatchObject({
      traceLifecycle: 'stream',
      environment: 'production'
    })
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.join('')).not.toContain('CLIENTNAME')
  })
})
