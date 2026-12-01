import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { CredentialCipher, REFUSE_FORMAT_1, SealedPurposes, sealedAad } from '@platform/core/crypto'
import type { OwnerClient } from '@platform/core/database-testing'
import { Events } from '@platform/core/events'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const OK = 200
const CREATED = 201
const PUBLIC_URL = 'https://8.8.8.8/hooks/switch'

// The switch of the binding is OFF (Step 7.3-S18, SEALED_BINDING_ENABLED), and since PR 4 it only turns the nightly sweep off: what the api writes is
// ALWAYS bound to its row (format 2), because the readers refuse format 1 and the database refuses it. This proves that an api that runs with the
// switch off still opens, with the refusal on, what it wrote (an app that cannot read what it writes). The suites of the other
// paths run with the switch on.
describe('The api with the switch of the binding off writes bound, and opens what it wrote', () => {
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

  it('writes the secret of a new webhook, and a rotated one, bound to the row (format 2), which opens with the refusal on and only with its data', async () => {
    expect(cipher.bindingEnabled).toBe(false)
    const made = await asAdmin()
      .post(ApiRoutes.settings.webhooks)
      .send({ url: PUBLIC_URL, events: [Events.ORDER_CREATED] })
      .expect(CREATED)
    const { id, secret } = made.body as { id: string; secret: string }
    const aad = sealedAad(SealedPurposes.WEBHOOK_SECRET, ctx.storeA.id, id)

    const row = await owner.webhook.findUniqueOrThrow({ where: { id } })
    expect((row.secret as Uint8Array)[0]).toBe(2)
    expect(cipher.open(row.secret, aad, REFUSE_FORMAT_1)).toEqual({ secret })
    expect(() => cipher.open(row.secret)).toThrow()

    const rotated = await asAdmin().post(ApiRoutes.settings.webhookSecret(id)).expect(OK)
    const after = await owner.webhook.findUniqueOrThrow({ where: { id } })
    expect((after.secret as Uint8Array)[0]).toBe(2)
    expect(cipher.open(after.secret, aad, REFUSE_FORMAT_1)).toEqual({
      secret: (rotated.body as { secret: string }).secret
    })
  })
})
