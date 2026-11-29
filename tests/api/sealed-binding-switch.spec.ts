import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { CredentialCipher, SealedPurposes, sealedAad } from '@platform/core/crypto'
import type { OwnerClient } from '@platform/core/database-testing'
import { Events } from '@platform/core/events'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const OK = 200
const CREATED = 201
const PUBLIC_URL = 'https://8.8.8.8/hooks/switch'

// The switch of the binding is OFF (Step 7.3-S18, SEALED_BINDING_ENABLED): what the api writes is what it always wrote, format 1 with no data to
// check, so a replica of the build before can still open it and the build can be rolled out in any order. The suites of the bound path
// (the others) run with the switch on.
describe('The api with the switch of the binding off', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let cipher: CredentialCipher

  beforeAll(async () => {
    owner = ownerClient()
    cipher = new CredentialCipher(Buffer.alloc(32, 7), undefined, {
      bindStored: false
    })
    app = await createTestApp([], builder =>
      builder.overrideProvider(CredentialCipher).useValue(cipher)
    )
    ctx = await seedTestContext(owner, app, prefix)
  })
  afterAll(async () => {
    await owner.webhook.deleteMany({ where: { storeId: ctx.storeA.id } })
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const asAdmin = () => api(app, ctx.adminA, ctx.storeA)

  it('writes the secret of a new webhook, and a rotated one, without data (format 1), which opens with the data or without them', async () => {
    const made = await asAdmin()
      .post(ApiRoutes.settings.webhooks)
      .send({ url: PUBLIC_URL, events: [Events.ORDER_CREATED] })
      .expect(CREATED)
    const { id, secret } = made.body as { id: string; secret: string }
    const aad = sealedAad(SealedPurposes.WEBHOOK_SECRET, ctx.storeA.id, id)

    const row = await owner.webhook.findUniqueOrThrow({ where: { id } })
    expect((row.secret as Uint8Array)[0]).toBe(1)
    expect(cipher.open(row.secret, aad)).toEqual({ secret })
    expect(cipher.open(row.secret)).toEqual({ secret })

    const rotated = await asAdmin().post(ApiRoutes.settings.webhookSecret(id)).expect(OK)
    const after = await owner.webhook.findUniqueOrThrow({ where: { id } })
    expect((after.secret as Uint8Array)[0]).toBe(1)
    expect(cipher.open(after.secret)).toEqual({
      secret: (rotated.body as { secret: string }).secret
    })
  })
})
