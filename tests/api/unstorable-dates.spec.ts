import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import type { OwnerClient } from '@platform/core/database-testing'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { ordersKit } from '../helpers/orders'

// The year 0000 passes the shape of a date and Postgres refuses it: a bad request of the client must never read as a
// failure of the server. Every route constant is asked with every name a date filter goes by
const DAY = '0000-01-01'
const MOMENT = '0000-01-01T00:00:00Z'
const QUERIES = [
  ...['from', 'to', 'date', 'dateFrom', 'asOf'].map(name => `${name}=${DAY}`),
  ...['from', 'to', 'before', 'at'].map(name => `${name}=${MOMENT}`)
]
const BAD_REQUEST = 400
const SERVER_ERROR = 500

// The route constants that are plain paths (the ones that take an id are functions)
const PATHS = [
  ...new Set(
    Object.values(ApiRoutes).flatMap(group =>
      Object.values(group as Record<string, unknown>).filter(
        (path): path is string => typeof path === 'string'
      )
    )
  )
]

describe('a date the database cannot hold', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
  })

  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const asAdmin = () => api(app, ctx.adminA, ctx.storeA)

  it('is never a failure of the server on any route that is read', async () => {
    const failed: string[] = []
    for (const path of PATHS) {
      for (const query of QUERIES) {
        const answer = await asAdmin().get(`${path}?${query}`)
        if (answer.status >= SERVER_ERROR) failed.push(`${answer.status} ${path}?${query}`)
      }
    }
    expect(PATHS.length).toBeGreaterThan(50)
    expect(failed).toEqual([])
  }, 120_000)

  it.each([
    `${ApiRoutes.pickups.list}?from=${DAY}&to=9999-12-31`,
    `${ApiRoutes.pickups.list}?to=${DAY}`,
    `${ApiRoutes.shipments.list}?from=${MOMENT}`,
    `${ApiRoutes.shipments.list}?to=${MOMENT}`
  ])('is refused as a bad request: %s', async path => {
    expect((await asAdmin().get(path)).status).toBe(BAD_REQUEST)
  })

  it('is refused as the scheduled day of a new order', async () => {
    const kit = ordersKit(owner, app, ctx)
    const answer = await asAdmin()
      .post(ApiRoutes.orders.create)
      .send(await kit.orderBody({ scheduledDeliveryDate: DAY }))
    expect(answer.status).toBe(BAD_REQUEST)
  })
})
