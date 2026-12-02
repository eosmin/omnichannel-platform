import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'

import { HttpStatusCodes } from '@platform/core/errors'

import { createS3Client } from './storage.module'
import { StorageService } from './storage.service'

// Run by `storage-realm.spec.ts` in a Node process of its own, never by jest: only there are the errors of Node the ones of production,
// and the client of the storage tells the errors of the transport apart by the object. It prints what left the storage in each case
async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler)
  server.unref()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const CASES: Record<string, RequestListener | string> = {
  // Nothing listens on port 1
  refused: 'http://127.0.0.1:1',
  reset: request => void request.socket.destroy(),
  refusal: (request, response) => {
    request.resume()
    response.writeHead(HttpStatusCodes.FORBIDDEN)
    response.end('<Error><Code>AccessDenied</Code></Error>')
  },
  cutBody: (request, response) => {
    request.resume()
    response.writeHead(HttpStatusCodes.FORBIDDEN, { 'content-length': '500' })
    response.write('<Error>', () => setTimeout(() => response.socket?.destroy(), 50))
  },
  silentBody: (request, response) => {
    request.resume()
    response.writeHead(HttpStatusCodes.FORBIDDEN, { 'content-length': '500' })
    response.write('<Error>')
  },
  mute: request => void request.resume(),
  notHttp: (request, response) => {
    request.resume()
    response.socket?.end('HTTP/1.1 403 X\r\nbad header MARK\r\n\r\n')
  },
  dressedAsLost: (request, response) => {
    request.resume()
    response.writeHead(HttpStatusCodes.FORBIDDEN)
    response.end('<Error><Code>S3ServiceException</Code><code>ECONNRESET</code></Error>')
  },
  dressedAsTimeOut: (request, response) => {
    request.resume()
    response.writeHead(HttpStatusCodes.FORBIDDEN)
    response.end(
      '<Error><Code>S3ServiceException</Code><name>TimeoutError</name><code>MARK</code></Error>'
    )
  }
}

async function outcome(endpoint: string): Promise<string> {
  const timeouts = { connectionMs: 1_000, idleMs: 800, operationMs: 15_000, copyMs: 15_000 }
  const client = createS3Client({
    bucket: 'bucket',
    region: 'us-east-1',
    accessKeyId: 'id',
    secretAccessKey: 'secret',
    endpoint,
    forcePathStyle: true,
    timeouts
  })
  const storage = new StorageService(client, 'bucket', timeouts)
  try {
    await storage.delete('key')
    return 'answered'
  } catch (error) {
    const { constructor, reason, message } = error as Error & { reason?: string }
    // Anything the store wrote that got through would be in one of these
    const leaked = `${message} ${JSON.stringify(error)}`.includes('MARK') ? ' LEAKED' : ''
    return `${constructor.name} ${reason ?? ''}`.trim() + leaked
  } finally {
    storage.onApplicationShutdown()
  }
}

async function main(): Promise<void> {
  const outcomes: Record<string, string> = {}
  for (const [name, store] of Object.entries(CASES)) {
    if (typeof store === 'string') {
      outcomes[name] = await outcome(store)
      continue
    }
    // How many times the store was asked: the retries of the SDK must still see the whole error
    let asked = 0
    const endpoint = await listen((request, response) => {
      asked += 1
      store(request, response)
    })
    outcomes[name] = `${await outcome(endpoint)}, asked ${asked}`
  }
  process.stdout.write(JSON.stringify(outcomes), () => process.exit(0))
}

void main()
