import { Writable } from 'node:stream'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'
import { pino } from 'pino'

import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import { GlobalExceptionFilter } from '@platform/core/http'
import { buildPinoHttpOptions, REDACTED_SECRET_KEYS } from '@platform/core/logger'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

jest.mock('@sentry/nestjs', () => ({ withScope: jest.fn(), captureException: jest.fn() }))

// Stands for a customer's address in a column that is not the one the constraint names
const PERSONAL_URL = 'https://customer.example/ana.perez@example.com'
const CHECK_NAME = 'chk_webhooks_secret_bound'

// A real error of the database, through the real filter and a real Pino: what a request that ends in a 5xx
// writes to the log must carry the name of the constraint and never the row that failed it.
describe('the log line of a constraint that fails with a 5xx', () => {
  const prefix = newRunPrefix()
  let owner: OwnerClient
  let app: INestApplication
  let context: TestContext

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    context = await seedTestContext(owner, app, prefix)
  })

  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  function logged(exception: unknown): { lines: string[]; status: number } {
    const lines: string[] = []
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString())
        done()
      }
    })
    const logger = pino(
      buildPinoHttpOptions({ level: 'info', redactedKeys: [...REDACTED_SECRET_KEYS] }) as never,
      stream
    )
    const filter = new GlobalExceptionFilter(logger as never, { inc: () => undefined } as never)
    let status = 0
    const response = {
      headersSent: false,
      status(code: number) {
        status = code
        return this
      },
      setHeader: () => response,
      json: () => response,
      send: () => response,
      end: () => response
    }
    const request = {
      correlationId: 'corr-log',
      path: '/api/v1/settings/webhooks',
      url: '/api/v1/settings/webhooks',
      method: 'POST',
      route: { path: '/api/v1/settings/webhooks' },
      user: { id: context.adminA.id },
      store: { id: context.storeA.id }
    }
    const host = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response })
    }
    filter.catch(exception, host as never)
    return { lines, status }
  }

  it('keeps the row out of the line for the error of Prisma and keeps the name of the check', async () => {
    const failure = await owner.webhook
      .create({
        data: {
          storeId: context.storeA.id,
          url: PERSONAL_URL,
          events: ['order.created'],
          secret: Buffer.from([1, 2, 3, 4]),
          createdBy: context.adminA.id
        }
      })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    expect(failure).toBeDefined()

    const { lines, status } = logged(failure)

    expect(status).toBe(500)
    const line = lines.join('')
    expect(line).not.toContain('ana.perez@example.com')
    expect(line).not.toContain('Failing row contains (')
    expect(line).toContain(CHECK_NAME)
  })

  it('keeps the row out of the line for the error of raw SQL and keeps its constraint and table', async () => {
    const client = new pg.Client({ connectionString: connectionUrls().owner })
    await client.connect()
    const failure = await client
      .query(
        `INSERT INTO webhooks (id, store_id, url, events, secret, created_by, updated_at)
         VALUES (gen_random_uuid()::text, $1, $2, ARRAY['order.created'], '\\x01aabbcc'::bytea, $3, now())`,
        [context.storeA.id, PERSONAL_URL, context.adminA.id]
      )
      .then(
        () => undefined,
        (error: unknown) => error
      )
    await client.end()
    expect(failure).toBeDefined()

    const { lines } = logged(failure)

    const line = lines.join('')
    expect(line).not.toContain('ana.perez@example.com')
    const parsed = JSON.parse(line) as { err: Record<string, unknown> }
    expect(parsed.err).toMatchObject({
      code: '23514',
      detail: '[redacted]',
      table: 'webhooks',
      constraint: CHECK_NAME
    })
  })
})
