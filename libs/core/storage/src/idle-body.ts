import type { IncomingMessage } from 'node:http'
import type { Readable } from 'node:stream'

import { StorageUnavailableError } from '@platform/core/errors'

const CHECKS_PER_IDLE = 4

// The SDK drops its timers when the headers arrive, so an answer that stops halfway would wait for good. This ends it with an error when
// no byte has come for `idleMs`. A reader that is slow is not a store that is: while there are bytes it has not taken, nothing is cut.
export function cutWhenIdle(body: Readable, idleMs: number): Readable {
  const response = body as IncomingMessage
  // Not a response of the network (a double in a test): there is nothing to watch
  const socket = response.socket
  if (socket === undefined || socket === null) return body
  // The timer the SDK may have left on the socket would cut a slow reader too
  socket.setTimeout(0)
  let received = socket.bytesRead
  let since = Date.now()
  const timer = setInterval(
    () => {
      if (response.complete) return clearInterval(timer)
      if (socket.bytesRead !== received || response.readableLength > 0) {
        received = socket.bytesRead
        since = Date.now()
      } else if (Date.now() - since >= idleMs) {
        clearInterval(timer)
        response.destroy(new StorageUnavailableError('IdleBody'))
      }
    },
    Math.ceil(idleMs / CHECKS_PER_IDLE)
  )
  timer.unref()
  response.once('close', () => clearInterval(timer))
  // The cut does not take down a process where nobody listens yet: Node does not emit the error of a response with no listener, and
  // whoever reads it later still gets it
  return response
}
