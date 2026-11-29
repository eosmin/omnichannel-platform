import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import { CredentialCipher, fiscalIssuerCredentialsAad, isBoundSealed } from '@platform/core/crypto'

import { FiscalIssuerService } from './fiscal-issuer.service'

// The issuer seals its credentials bound to its organization when the switch of the binding is on (Step 7.3-S18, PR 3), and as it always did
// when it is off; the reader opens both.
describe('FiscalIssuerService (the binding of the credentials to their row)', () => {
  const key = randomBytes(32)
  const logger = { setContext: () => undefined, error: () => undefined } as unknown as PinoLogger
  const actor = { userId: 'user-1', storeId: 'store-1' } as never
  const body = {
    providerId: 'p',
    legalName: 'Legal',
    taxId: 'T',
    address: { line: 'x' },
    environment: 'sandbox',
    credentials: { token: 'secret' }
  } as never

  function build(
    cipher: CredentialCipher,
    existing: { credentialsEncrypted: Uint8Array | null } | null
  ) {
    const upsert = jest.fn().mockResolvedValue({})
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      fiscalIssuer: { findUnique: jest.fn().mockResolvedValue(existing), upsert }
    }
    const row = {
      providerId: 'p',
      environment: 'sandbox',
      issueOn: 'delivered',
      address: {},
      updatedAt: new Date(0),
      credentialsEncrypted: null
    }
    const prisma = {
      transaction: (work: (t: typeof tx) => unknown) => Promise.resolve(work(tx)),
      client: { fiscalIssuer: { findUnique: jest.fn().mockResolvedValue(row) } }
    }
    const provider = {
      manifest: { environments: ['sandbox'] },
      validateIssuer: jest.fn().mockReturnValue({ ok: true })
    }
    const service = new FiscalIssuerService(
      prisma as never,
      { log: jest.fn() } as never,
      cipher,
      { find: () => provider } as never,
      logger
    )
    return { service, upsert, provider }
  }

  const sealedOf = (upsert: jest.Mock): Uint8Array =>
    (upsert.mock.calls[0] as [{ create: { credentialsEncrypted: Uint8Array } }])[0].create
      .credentialsEncrypted

  it.each([
    ['off', false, 1],
    ['on', true, 2]
  ])(
    'with the switch %s the credentials are written in format %s... byte %s',
    async (_n, enabled, format) => {
      const cipher = new CredentialCipher(key, undefined, { bindStored: enabled })
      const { service, upsert } = build(cipher, null)

      await service.upsert('org-1', body, actor)

      const sealed = sealedOf(upsert)
      expect(Buffer.from(sealed)[0]).toBe(format)
      expect(isBoundSealed(sealed)).toBe(enabled)
      expect(cipher.open(sealed, fiscalIssuerCredentialsAad('org-1'))).toEqual({ token: 'secret' })
      if (enabled) {
        expect(() => cipher.open(sealed, fiscalIssuerCredentialsAad('org-2'))).toThrow()
      }
    }
  )

  it('keeps the stored credentials when none are sent: opens them with the data of its organization and seals them again bound', async () => {
    const cipher = new CredentialCipher(key, undefined, { bindStored: true })
    const stored = new Uint8Array(
      cipher.seal({ token: 'kept' }, fiscalIssuerCredentialsAad('org-1'))
    )
    const { service, upsert, provider } = build(cipher, {
      credentialsEncrypted: stored,
      providerId: 'p',
      environment: 'sandbox',
      nextSequence: 1,
      registrationId: null,
      activityCode: null,
      establishmentCode: null,
      establishmentType: null,
      pointOfSaleCode: null,
      phone: null,
      email: null
    } as never)
    const withoutCredentials = { ...(body as unknown as object), credentials: undefined }

    await service.upsert('org-1', withoutCredentials as never, actor)

    expect(provider.validateIssuer).toHaveBeenCalledWith(expect.anything(), {
      credentials: { token: 'kept' }
    })
    expect(isBoundSealed(sealedOf(upsert))).toBe(true)
  })

  it('refuses credentials copied from another organization', async () => {
    const cipher = new CredentialCipher(key, undefined, { bindStored: true })
    const foreign = new Uint8Array(cipher.seal({ token: 'x' }, fiscalIssuerCredentialsAad('org-9')))
    const { service } = build(cipher, {
      credentialsEncrypted: foreign,
      providerId: 'p',
      environment: 'sandbox',
      nextSequence: 1,
      registrationId: null,
      activityCode: null,
      establishmentCode: null,
      establishmentType: null,
      pointOfSaleCode: null,
      phone: null,
      email: null
    } as never)
    const withoutCredentials = { ...(body as unknown as object), credentials: undefined }

    await expect(service.upsert('org-1', withoutCredentials as never, actor)).rejects.toThrow(
      'stored credentials cannot be read'
    )
  })
})
