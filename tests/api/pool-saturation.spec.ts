import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { generateToken, hashToken } from '@platform/core/crypto'
import { PrismaService } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import { VerificationTokenType } from '@platform/core/domain'
import { ApiLockTimeout, ApiPoolConnectTimeout, ErrorCodes } from '@platform/core/errors'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { anonymousApi, apiWithoutStore } from '../helpers/http'

const SERVICE_UNAVAILABLE = 503
const OK = 200
const NOT_FOUND = 404
const UNAUTHORIZED = 401
// The pool of the api (PrismaService default). The hogs fill it; the requests of the suite then wait for a connection
const POOL_SIZE = 20
// Long enough to outlast the wait of a request, short enough to free the pool before the next test
const HOG_SECONDS = 9
const MARGIN_MS = 3_000

interface ErrorBody {
  error: { code: string; metadata?: { retryAfterSeconds?: number } }
}

// A saturated pool (a slow query or a lock that holds every connection) used to leave the public routes that read outside a tenant
// transaction waiting for ever: the pool of pg waits with no limit unless it is given connectionTimeoutMillis. Now they answer
// 503 DATABASE_BUSY after the wait of the api, as the routes with a tenant do, and answer as ever once the pool is free.
describe('a saturated pool of the database, on the public routes', () => {
  const prefix = newRunPrefix()
  let owner: OwnerClient
  let app: INestApplication
  let ctx: TestContext
  let hogs: Promise<unknown>[] = []

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled(hogs)
    await app.close()
    await cleanUp(owner, prefix)
    await owner.$disconnect()
  }, 60_000)

  // Every connection of the pool of the api busy for HOG_SECONDS. The sleeps go through the PrismaService of the app itself
  async function saturate(): Promise<void> {
    const prisma = app.get(PrismaService, { strict: false })
    hogs = Array.from({ length: POOL_SIZE }, () =>
      Promise.resolve(prisma.client.$queryRawUnsafe(`SELECT pg_sleep(${HOG_SECONDS})`)).catch(
        () => undefined
      )
    )
    // Let the sleeps take their connections
    await new Promise(resolve => setTimeout(resolve, 1_500))
  }

  async function timed(
    run: () => Promise<{ status: number; body: unknown; headers: Record<string, unknown> }>
  ) {
    const started = Date.now()
    const response = await run()
    return { response, ms: Date.now() - started }
  }

  function expectBusy(result: Awaited<ReturnType<typeof timed>>): void {
    const { response, ms } = result
    expect(response.status).toBe(SERVICE_UNAVAILABLE)
    expect((response.body as ErrorBody).error.code).toBe(ErrorCodes.DATABASE_BUSY)
    expect((response.body as ErrorBody).error.metadata?.retryAfterSeconds).toBe(
      ApiLockTimeout.RETRY_AFTER_SECONDS
    )
    expect(response.headers['retry-after']).toBe(String(ApiLockTimeout.RETRY_AFTER_SECONDS))
    // After the wait of the api, not after the pool is free (HOG_SECONDS) and never for ever
    expect(ms).toBeGreaterThanOrEqual(ApiPoolConnectTimeout.DEFAULT_MS - 500)
    expect(ms).toBeLessThan(ApiPoolConnectTimeout.DEFAULT_MS + MARGIN_MS)
  }

  it('answers 503 DATABASE_BUSY on the three of them within the wait of the api, spends no token, and answers as ever when the pool is free', async () => {
    const userId = ctx.adminA.id
    const token = generateToken()
    await owner.verificationToken.create({
      data: {
        type: VerificationTokenType.MAGIC_LINK,
        tokenHash: hashToken(token),
        userId,
        expiresAt: new Date(Date.now() + 60_000)
      }
    })
    const anon = anonymousApi(app)
    const carrierId = randomUUID()

    await saturate()
    const [consume, invitation, carrier] = await Promise.all([
      timed(async () => anon.post(ApiRoutes.auth.magicLinkConsume).send({ token })),
      timed(async () => anon.get(ApiRoutes.invitations.byToken(generateToken()))),
      timed(async () => anon.post(ApiRoutes.webhooks.carrier(carrierId)).send({}))
    ])
    expectBusy(consume)
    expectBusy(invitation)
    expectBusy(carrier)

    // The busy answer spent nothing: the link is still good once the pool is free
    await Promise.allSettled(hogs)
    expect((await anon.post(ApiRoutes.auth.magicLinkConsume).send({ token })).status).toBe(OK)
    expect((await anon.get(ApiRoutes.invitations.byToken(generateToken()))).status).toBe(NOT_FOUND)
    expect(
      (await anon.post(ApiRoutes.auth.magicLinkConsume).send({ token: generateToken() })).status
    ).toBe(UNAUTHORIZED)
  }, 60_000)

  it('answers the same busy 503 to a route with a tenant (the wait of the transaction), so every route says it alike', async () => {
    await saturate()

    const { response, ms } = await timed(async () =>
      apiWithoutStore(app, ctx.adminA).get(ApiRoutes.auth.me)
    )

    expect(response.status).toBe(SERVICE_UNAVAILABLE)
    expect((response.body as ErrorBody).error.code).toBe(ErrorCodes.DATABASE_BUSY)
    expect(ms).toBeLessThan(ApiPoolConnectTimeout.DEFAULT_MS + MARGIN_MS)
    await Promise.allSettled(hogs)
  }, 60_000)
})
