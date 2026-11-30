import { randomBytes } from 'node:crypto'

import { CredentialCipher, excludedSubjectSellerAad } from '@platform/core/crypto'
import type { PrismaTransaction } from '@platform/core/database'

import { collectSellerExport } from './dsr-seller-export-data'

// The index of the runtime pulls the modules that read the environment, which a unit spec never loads
jest.mock('@platform/fiscal/runtime', () => ({ sellerIndexPendingWhere: jest.fn(() => ({})) }))

// The export of a seller opens the sealed seller of each purchase with the data that bind it to its row (Step 7.3-S18, PR 3-C)
describe('collectSellerExport (the sealed seller is opened with its data)', () => {
  const key = randomBytes(32)
  const bound = new CredentialCipher(key, undefined, { bindStored: true })
  const plain = new CredentialCipher(key)
  const seller = { documentNumber: '06141234-5', name: 'A Seller' }
  const purchase = (sealed: Uint8Array) => ({
    id: 'purchase-1',
    purchasedOn: new Date('2026-01-01T00:00:00Z'),
    sellerDocumentType: '13',
    sellerEncrypted: sealed,
    documentSeries: null,
    generationCode: null,
    amountCents: 100,
    vatWithheldCents: 0,
    incomeTaxWithheldCents: 0,
    operationType: '1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    void: null,
    lines: []
  })
  const txOf = (rows: unknown[]) =>
    ({
      excludedSubjectPurchase: {
        count: () => Promise.resolve(0),
        findMany: () => Promise.resolve(rows)
      },
      fiscalDocument: { findMany: () => Promise.resolve([]) },
      media: { findMany: () => Promise.resolve([]) }
    }) as unknown as PrismaTransaction
  const depsOf = (cipher: CredentialCipher) => ({
    indexKeyId: 'k',
    head: () => Promise.resolve(null),
    open: (sealed: Uint8Array, aad?: string) => cipher.openRotating(sealed, aad).credentials
  })
  const purchasesOf = (content: Awaited<ReturnType<typeof collectSellerExport>>) =>
    content.files.find(file => file.name === 'purchases.json')?.json as { seller: object }[]

  it('exports a seller bound to its own purchase (format 2)', async () => {
    const sealed = new Uint8Array(
      bound.seal(seller, excludedSubjectSellerAad('org-1', 'purchase-1'))
    )
    const content = await collectSellerExport(
      txOf([purchase(sealed)]),
      'org-1',
      'hash',
      depsOf(bound)
    )
    expect(purchasesOf(content)[0]?.seller).toMatchObject(seller)
  })

  it('fails the whole export for a seller bound to another purchase or organization', async () => {
    for (const aad of [
      excludedSubjectSellerAad('org-1', 'purchase-2'),
      excludedSubjectSellerAad('org-2', 'purchase-1')
    ]) {
      const sealed = new Uint8Array(bound.seal(seller, aad))
      await expect(
        collectSellerExport(txOf([purchase(sealed)]), 'org-1', 'hash', depsOf(bound))
      ).rejects.toThrow()
    }
  })

  it('still exports a seller stored without the data (format 1)', async () => {
    const content = await collectSellerExport(
      txOf([purchase(new Uint8Array(plain.seal(seller)))]),
      'org-1',
      'hash',
      depsOf(bound)
    )
    expect(purchasesOf(content)[0]?.seller).toMatchObject(seller)
  })
})
