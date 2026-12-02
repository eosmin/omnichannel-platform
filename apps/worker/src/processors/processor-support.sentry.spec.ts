import * as Sentry from '@sentry/nestjs'
import type { Job } from 'bullmq'

import { QueueNames } from '@platform/core/queues'

import { ProcessorSupport } from './processor-support'

const captured: Sentry.Event[] = []

describe('ProcessorSupport and the trail Sentry keeps', () => {
  beforeAll(() => {
    Sentry.init({
      dsn: 'https://key@o1.ingest.sentry.io/1',
      // Nothing of a test leaves the machine
      transport: options =>
        Sentry.createTransport(options, () => Promise.resolve({ statusCode: 200 })),
      beforeSend: event => {
        captured.push(event)
        return null
      }
    })
  })
  afterAll(() => Sentry.close())

  it('does not hand the trail of one job to the error of another', async () => {
    const quiet = { info: () => undefined, setContext: () => undefined }
    const metric = { observe: () => undefined, inc: () => undefined }
    const support = new (
      ProcessorSupport as unknown as new (...args: unknown[]) => ProcessorSupport
    )({}, metric, metric, metric, metric, quiet)
    const job = { id: '1', name: 'job', data: { correlationId: 'c' } } as Job<never>

    await support.run(QueueNames.HEAVY_PROCESSING, job, () => {
      Sentry.addBreadcrumb({ category: 'http', message: 'of the first job' })
      return Promise.resolve()
    })
    await support.run(QueueNames.HEAVY_PROCESSING, job, () => {
      Sentry.captureException(new Error('in the second job'))
      return Promise.resolve()
    })
    await Sentry.flush(2000)

    expect(captured).toHaveLength(1)
    expect(JSON.stringify(captured[0]?.breadcrumbs ?? [])).not.toContain('of the first job')
  })
})
