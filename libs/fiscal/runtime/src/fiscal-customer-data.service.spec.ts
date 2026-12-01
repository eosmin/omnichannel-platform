import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import { CredentialCipher, customerFiscalDataAad, isBoundSealed } from '@platform/core/crypto'

import { FiscalCustomerDataService } from './fiscal-customer-data.service'

// What the writer and the readers of the tax data of a customer do with the data that binds the value to its row (Step 7.3-S18, PR 3). The
// switch off writes the format that the build before wrote; the switch on writes format 2; the reader opens both.
describe('FiscalCustomerDataService (the binding of the value to its row)', () => {
  const key = randomBytes(32)
  const logger = { setContext: () => undefined, error: () => undefined } as unknown as PinoLogger
  const actor = { userId: 'user-1', storeId: 'store-1' } as never

  function build(
    cipher: CredentialCipher,
    stored: { id: string; dataEncrypted: Uint8Array } | null
  ) {
    const create = jest.fn().mockResolvedValue({})
    const updateMany = jest.fn().mockResolvedValue({ count: 1 })
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ merged_into_id: null, erased_at: null }]),
      customerFiscalData: { findFirst: jest.fn().mockResolvedValue(stored), create, updateMany },
      fiscalIssuer: { findUnique: jest.fn().mockResolvedValue(null) }
    }
    const prisma = {
      transaction: (work: (t: typeof tx) => unknown) => Promise.resolve(work(tx)),
      client: {
        customerFiscalData: { findFirst: jest.fn().mockResolvedValue(stored) },
        customer: { findFirst: jest.fn().mockResolvedValue({ id: 'cust-1' }) }
      }
    }
    const service = new FiscalCustomerDataService(
      prisma as never,
      { log: jest.fn() } as never,
      cipher,
      { find: jest.fn() } as never,
      logger
    )
    return { service, create, updateMany }
  }

  const written = (call: { data: { dataEncrypted: Uint8Array } }): Uint8Array =>
    call.data.dataEncrypted

  it.each([
    ['off', false],
    ['on', true]
  ])(
    'with the switch %s a new row is written bound, to the id it is inserted with (the switch no longer decides it)',
    async (_n, enabled) => {
      const cipher = new CredentialCipher(key, undefined, { bindStored: enabled })
      const { service, create } = build(cipher, null)

      await service.put('org-1', 'store-1', 'cust-1', { taxId: 'T-1' }, actor)

      const call = create.mock.calls[0] as [{ data: { id: string; dataEncrypted: Uint8Array } }]
      expect(isBoundSealed(written(call[0]))).toBe(true)
      expect(Buffer.from(written(call[0]))[0]).toBe(2)
      const aad = customerFiscalDataAad('store-1', call[0].data.id)
      expect(cipher.open(written(call[0]), aad)).toMatchObject({ taxId: 'T-1' })
      expect(() =>
        cipher.open(written(call[0]), customerFiscalDataAad('store-1', 'other'))
      ).toThrow()
      expect(() =>
        cipher.open(written(call[0]), customerFiscalDataAad('store-2', call[0].data.id))
      ).toThrow()
    }
  )

  it("with the switch on, an update keeps the id of the row and seals against it; the reader opens a value bound to it and refuses another row's", async () => {
    const cipher = new CredentialCipher(key, undefined, { bindStored: true })
    const mine = new Uint8Array(
      cipher.seal({ taxId: 'T-1' }, customerFiscalDataAad('store-1', 'row-1'))
    )
    const { service, updateMany } = build(cipher, { id: 'row-1', dataEncrypted: mine })

    await service.put('org-1', 'store-1', 'cust-1', { name: 'Ana' }, actor)

    const call = updateMany.mock.calls[0] as [
      { where: { id: string }; data: { dataEncrypted: Uint8Array } }
    ]
    expect(call[0].where.id).toBe('row-1')
    expect(cipher.open(written(call[0]), customerFiscalDataAad('store-1', 'row-1'))).toMatchObject({
      taxId: 'T-1',
      name: 'Ana'
    })

    // A value copied from another row opens nowhere else: the writer refuses to merge into it and the answer is "write it again"
    const copied = new Uint8Array(
      cipher.seal({ taxId: 'T-9' }, customerFiscalDataAad('store-1', 'row-9'))
    )
    const other = build(cipher, { id: 'row-1', dataEncrypted: copied })
    await expect(other.service.get('store-1', 'cust-1')).rejects.toThrow('cannot be read')
  })

  it("refuses a value stored in format 1: the column holds none any more (PR 4), a copy of an unbound value is not this row's", async () => {
    const cipher = new CredentialCipher(key, undefined, { bindStored: true })
    const v1 = new Uint8Array(cipher.seal({ taxId: 'T-1' }))
    const { service } = build(cipher, { id: 'row-1', dataEncrypted: v1 })
    await expect(service.get('store-1', 'cust-1')).rejects.toThrow('cannot be read')
  })
})
