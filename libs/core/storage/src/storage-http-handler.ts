import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { Readable } from 'node:stream'

import { NodeHttpHandler } from '@smithy/node-http-handler'

import { StorageRequestTimeouts, type StorageTimeouts } from '@platform/core/storage'

import { cutWhenIdle } from './idle-body'

// The header that makes a request a copy: the store does it and says nothing until it has
const COPY_SOURCE_HEADER = 'x-amz-copy-source'

// The limit to connect, on the socket as it is made. The one of the SDK starts with the request, so it also counts the wait for a free
// connection and would refuse requests of a healthy store while many downloads are open
function limitConnect<A extends HttpAgent>(agent: A, ms: number, connected: string): A {
  const create = agent.createConnection.bind(agent)
  agent.createConnection = (...args: Parameters<typeof create>) => {
    const socket = create(...args)
    if (socket === null || socket === undefined) return socket
    const timer = setTimeout(() => {
      socket.destroy(
        Object.assign(new Error('the connection was not made in time'), { name: 'TimeoutError' })
      )
    }, ms)
    const done = (): void => clearTimeout(timer)
    socket.once(connected, done).once('close', done)
    return socket
  }
  return agent
}

type Handle = NodeHttpHandler['handle']

// Every request is cut when no byte moves, also while its answer is being read: the SDK drops its timers when the headers arrive. A copy
// may be silent for as long as its own cap
export class StorageHttpHandler extends NodeHttpHandler {
  private readonly copies: NodeHttpHandler
  private readonly idleMs: number
  private readonly copyIdleMs: number

  constructor(timeouts: StorageTimeouts) {
    const options = { keepAlive: true, maxSockets: StorageRequestTimeouts.MAX_SOCKETS }
    const httpAgent = limitConnect(new HttpAgent(options), timeouts.connectionMs, 'connect')
    const httpsAgent = limitConnect(new HttpsAgent(options), timeouts.connectionMs, 'secureConnect')
    const copyIdleMs = Math.max(timeouts.idleMs, timeouts.copyMs)
    super({ httpAgent, httpsAgent, socketTimeout: timeouts.idleMs })
    this.copies = new NodeHttpHandler({ httpAgent, httpsAgent, socketTimeout: copyIdleMs })
    this.idleMs = timeouts.idleMs
    this.copyIdleMs = copyIdleMs
  }

  override async handle(...[request, options]: Parameters<Handle>): ReturnType<Handle> {
    const copy = COPY_SOURCE_HEADER in request.headers
    const answer = await (copy
      ? this.copies.handle(request, options)
      : super.handle(request, options))
    const body: unknown = answer.response.body
    if (body instanceof Readable) cutWhenIdle(body, copy ? this.copyIdleMs : this.idleMs)
    return answer
  }

  override destroy(): void {
    this.copies.destroy()
    super.destroy()
  }
}
