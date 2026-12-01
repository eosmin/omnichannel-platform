import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import { sellerIndexKeyOf } from '@platform/core/compliance'
import { CredentialCipher, excludedSubjectSellerAad } from '@platform/core/crypto'

import { SellerIndexSweeper } from './seller-index.sweeper'

// The index of the runtime pulls the modules that read the environment, which a unit spec never loads
jest.mock('@platform/fiscal/runtime', () => ({ sellerIndexPendingWhere: jest.fn() }))

// The nightly index opens the sealed seller with the data that bind it to its purchase and organization (Step 7.3-S18, PR 3-C)
describe('SellerIndexSweeper (the seller is opened with its data)', () => {
  const key = randomBytes(32)
  const bound = new CredentialCipher(key, undefined, { bindStored: true })
  const plain = new CredentialCipher(key)
  const indexKey = sellerIndexKeyOf({ jwtSecret: 'x'.repeat(40), sellerIndexKey: undefined })
  const seller = { documentNumber: '06141234-5', name: 'A Seller' }

  function sweeper(cipher: CredentialCipher) {
    const queryRaw = jest.fn().mockResolvedValue([{ changed: true }])
    const instance = Object.assign(Object.create(SellerIndexSweeper.prototype), {
      cipher,
      indexKey,
      prisma: { client: { $queryRaw: queryRaw } },
      logger: { error: jest.fn(), warn: jest.fn() } as unknown as PinoLogger
    }) as unknown as {
      index: (organizationId: string, row: object) => Promise<string>
    }
    return { instance, queryRaw }
  }
  const row = (sealed: Uint8Array) => ({
    id: 'purchase-1',
    sellerDocumentType: '13',
    sellerEncrypted: sealed,
    sellerDocumentHash: null
  })

  it('indexes a seller bound to its purchase and organization', async () => {
    const { instance, queryRaw } = sweeper(bound)
    await instance.index(
      'org-1',
      row(new Uint8Array(bound.seal(seller, excludedSubjectSellerAad('org-1', 'purchase-1'))))
    )
    expect(queryRaw).toHaveBeenCalledTimes(1)
  })

  it('refuses a seller moved to another purchase or another organization, and writes nothing', async () => {
    for (const aad of [
      excludedSubjectSellerAad('org-1', 'purchase-2'),
      excludedSubjectSellerAad('org-2', 'purchase-1')
    ]) {
      const { instance, queryRaw } = sweeper(bound)
      await expect(
        instance.index('org-1', row(new Uint8Array(bound.seal(seller, aad))))
      ).rejects.toThrow()
      expect(queryRaw).not.toHaveBeenCalled()
    }
  })

  it('does not index a seller stored without the data: the column holds none any more (PR 4)', async () => {
    const { instance, queryRaw } = sweeper(bound)
    await expect(instance.index('org-1', row(new Uint8Array(plain.seal(seller))))).rejects.toThrow()
    expect(queryRaw).not.toHaveBeenCalled()
  })
})
