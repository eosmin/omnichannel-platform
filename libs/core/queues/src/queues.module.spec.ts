import { queueConnectionOptions } from './queues.module'

const URL = 'redis://127.0.0.1:6379'

describe('queueConnectionOptions', () => {
  it('keeps the offline queue of a producer-only process off, so an add fails fast when Redis is down', () => {
    expect(queueConnectionOptions({ redisUrl: URL, producerOnly: true })).toEqual({
      url: URL,
      maxRetriesPerRequest: null,
      enableOfflineQueue: false
    })
  })

  it('leaves the offline queue alone for the worker, whose blocking connections must survive a restart of Redis', () => {
    const options = queueConnectionOptions({ redisUrl: URL })
    expect(options).toEqual({ url: URL, maxRetriesPerRequest: null })
    expect('enableOfflineQueue' in options).toBe(false)
    expect(queueConnectionOptions({ redisUrl: URL, producerOnly: false })).toEqual(options)
  })
})
