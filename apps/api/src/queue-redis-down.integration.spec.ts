import { randomUUID } from 'node:crypto'
import net from 'node:net'

import { Queue } from 'bullmq'

import { isRedisUnavailableError } from '@platform/core/errors'
import { queueConnectionOptions } from '@platform/core/queues-module'

import { REDIS_URL } from './testing/test-env'

const FAST_ENOUGH_MS = 3000
// How long an add that waits for Redis to come back is watched before it is called a hang
const HANG_WATCH_MS = 2000

// A TCP door in front of the Redis of the run that the test can shut in the middle of the run: killing the real server is not possible
// where Redis is a service of the CI. Everything that goes through it is relayed until `kill`.
class RedisDoor {
  private readonly sockets = new Set<net.Socket>()
  private readonly server: net.Server

  private constructor(target: URL) {
    this.server = net.createServer(client => {
      const upstream = net.connect(Number(target.port || 6379), target.hostname)
      for (const socket of [client, upstream]) {
        this.sockets.add(socket)
        socket.on('error', () => socket.destroy())
        socket.on('close', () => this.sockets.delete(socket))
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })
  }

  static async open(): Promise<RedisDoor> {
    const door = new RedisDoor(new URL(REDIS_URL))
    await new Promise<void>(resolve => door.server.listen(0, '127.0.0.1', resolve))
    return door
  }

  // The URL of the run with the door's address: the user, the password and the database of the run are kept
  get url(): string {
    const door = new URL(REDIS_URL)
    door.hostname = '127.0.0.1'
    door.port = String((this.server.address() as net.AddressInfo).port)
    return door.toString()
  }

  // Cuts the open connections and stops listening, so that the next connection is refused: Redis went down after the api started
  async kill(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

// The errors each queue emitted: a refused reconnection is the sign that its client noticed that Redis is gone
const errorsOf = new WeakMap<Queue, number>()

// Shuts the door and waits for the queue to report a NEW error (the count is taken before the cut: an earlier one does not count), not a
// fixed pause. If none comes the test fails here, saying why, and not later as a hang. A command that was already sent when the connection
// drops is the one a request in flight at that instant has: it is kept for when Redis comes back (a limit, written in the plan); the ones
// that come after are what this test is about.
async function cutRedis(door: RedisDoor, queue: Queue): Promise<void> {
  const before = errorsOf.get(queue) ?? 0
  await door.kill()
  const start = Date.now()
  while ((errorsOf.get(queue) ?? 0) <= before) {
    if (Date.now() - start >= 5000) throw new Error('the client never noticed that Redis went down')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const hung = Symbol('hung')

// Resolves to `hung` when the promise did not settle in time, whatever it settles to later
function watch(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => error
    ),
    new Promise<symbol>(resolve => setTimeout(() => resolve(hung), ms).unref())
  ])
}

describe('queue.add when Redis goes down after the api started', () => {
  const queues: Queue[] = []
  const doors: RedisDoor[] = []

  function queueBehind(door: RedisDoor, producerOnly: boolean): Queue {
    const queue = new Queue(`it-q5-${randomUUID().slice(0, 8)}`, {
      connection: queueConnectionOptions({ redisUrl: door.url, producerOnly })
    })
    // Never let the connection errors of a dead Redis become an unhandled event of the test run
    queue.on('error', () => errorsOf.set(queue, (errorsOf.get(queue) ?? 0) + 1))
    queues.push(queue)
    return queue
  }

  afterAll(async () => {
    // `queue.close()` waits for Redis and hangs when it is dead: the connections are dropped instead
    // Neither waits for the other or for more than a moment: a dead Redis never answers a goodbye
    const bounded = (work: Promise<unknown>): Promise<unknown> =>
      Promise.race([
        work.catch(() => undefined),
        new Promise(resolve => setTimeout(resolve, 2000).unref())
      ])
    await Promise.all(queues.map(queue => bounded(queue.disconnect())))
    await Promise.all(doors.map(door => bounded(door.kill())))
  })

  it('fails in milliseconds with an error the filter answers as 503 for a producer-only queue', async () => {
    const door = await RedisDoor.open()
    doors.push(door)
    const queue = queueBehind(door, true)
    await queue.add('probe', { n: 1 })

    await cutRedis(door, queue)
    const started = Date.now()
    const outcome = await watch(queue.add('probe', { n: 2 }), FAST_ENOUGH_MS)

    expect(outcome).not.toBe(hung)
    expect(Date.now() - started).toBeLessThan(FAST_ENOUGH_MS)
    expect(isRedisUnavailableError(outcome)).toBe(true)
  })

  it('hangs for a queue that keeps the offline queue, which is what the worker needs', async () => {
    const door = await RedisDoor.open()
    doors.push(door)
    const queue = queueBehind(door, false)
    await queue.add('probe', { n: 1 })

    await cutRedis(door, queue)
    const outcome = await watch(queue.add('probe', { n: 2 }), HANG_WATCH_MS)

    expect(outcome).toBe(hung)
  })
})
