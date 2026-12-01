import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import { sellerIndexKeyOf } from '@platform/core/compliance'
import { CredentialCipher, excludedSubjectSellerAad, isBoundSealed } from '@platform/core/crypto'

import { ExcludedSubjectPurchasesService } from './excluded-subject-purchases.service'

// The index of the runtime pulls the modules that read the environment, which a unit spec never loads
jest.mock('@platform/fiscal/runtime', () => ({ FiscalPurchaseDocumentService: class {} }))

// The seller of a purchase is sealed against its purchase and organization, and read back with the same data (Step 7.3-S18, PR 3-C)
describe('ExcludedSubjectPurchasesService (the sealed seller)', () => {
  const key = randomBytes(32)
  const seller = { documentNumber: '06141234-5', name: 'A Seller' }
  const indexKey = sellerIndexKeyOf({ jwtSecret: 'x'.repeat(40), sellerIndexKey: undefined })
  const logError = jest.fn()
  const logger = { error: logError, setContext: () => undefined } as unknown as PinoLogger

  const readerOf = (cipher: CredentialCipher) =>
    Object.assign(Object.create(ExcludedSubjectPurchasesService.prototype), {
      cipher,
      logger
    }) as unknown as {
      sellerOf: (row: {
        id: string
        organizationId: string
        sellerEncrypted: Uint8Array
        sellerErasedAt?: Date | null
      }) => { documentNumber: string; name: string } | null
    }

  it('reads a seller bound to its own purchase, and shows none for one moved to another', () => {
    const bound = new CredentialCipher(key, undefined, { bindStored: true })
    const sealed = new Uint8Array(bound.seal(seller, excludedSubjectSellerAad('org-1', 'p-1')))
    const reader = readerOf(bound)
    expect(
      reader.sellerOf({ id: 'p-1', organizationId: 'org-1', sellerEncrypted: sealed })
    ).toEqual(seller)
    expect(
      reader.sellerOf({ id: 'p-2', organizationId: 'org-1', sellerEncrypted: sealed })
    ).toBeNull()
    expect(
      reader.sellerOf({ id: 'p-1', organizationId: 'org-2', sellerEncrypted: sealed })
    ).toBeNull()
  })

  it('logs a seller that does not open by its error name and row id, never by what it holds', () => {
    const bound = new CredentialCipher(key, undefined, { bindStored: true })
    const sealed = new Uint8Array(bound.seal(seller, excludedSubjectSellerAad('org-1', 'p-2')))
    logError.mockClear()
    readerOf(bound).sellerOf({ id: 'p-1', organizationId: 'org-1', sellerEncrypted: sealed })
    const logged = JSON.stringify(logError.mock.calls)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logged).toContain('p-1')
    expect(logged).not.toContain(seller.documentNumber)
    expect(logged).not.toContain(seller.name)
  })

  it('shows no seller for one stored without the data: the column holds none any more (PR 4)', () => {
    const sealed = new Uint8Array(new CredentialCipher(key).seal(seller))
    const reader = readerOf(new CredentialCipher(key, undefined, { bindStored: true }))
    expect(
      reader.sellerOf({ id: 'p-1', organizationId: 'org-1', sellerEncrypted: sealed })
    ).toBeNull()
  })

  // An erased seller (the retention ended) has an empty seal on purpose: it is not opened, and it is not an error to log
  it('shows no seller for an erased one, without opening its empty seal and without logging an error', () => {
    const cipher = new CredentialCipher(key, undefined, { bindStored: true })
    const opened = jest.spyOn(cipher, 'openRotating')
    logError.mockClear()
    const reader = readerOf(cipher)
    expect(
      reader.sellerOf({
        id: 'p-1',
        organizationId: 'org-1',
        sellerEncrypted: new Uint8Array(0),
        sellerErasedAt: new Date('2026-11-01T00:00:00Z')
      })
    ).toBeNull()
    expect(opened).not.toHaveBeenCalled()
    expect(logError).not.toHaveBeenCalled()
    // A live one (null) is read as before
    const sealed = new Uint8Array(cipher.seal(seller, excludedSubjectSellerAad('org-1', 'p-1')))
    expect(
      reader.sellerOf({
        id: 'p-1',
        organizationId: 'org-1',
        sellerEncrypted: sealed,
        sellerErasedAt: null
      })
    ).toEqual(seller)
  })

  describe('the writer', () => {
    // `create` stops at the insert: the test wants the bytes it was given, not the rest of the request
    async function written(cipher: CredentialCipher): Promise<{ id: string; sealed: Uint8Array }> {
      let captured: { id: string; sealed: Uint8Array } | undefined
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        excludedSubjectPurchase: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest
            .fn()
            .mockImplementation((args: { data: { id: string; sellerEncrypted: Uint8Array } }) => {
              captured = { id: args.data.id, sealed: args.data.sellerEncrypted }
              throw new Error('stop')
            })
        }
      }
      const service = new ExcludedSubjectPurchasesService(
        { transaction: (work: (t: unknown) => Promise<unknown>) => work(tx) } as never,
        {} as never,
        {
          excludedSubjectProblems: jest.fn().mockResolvedValue([]),
          hasIssuer: jest.fn().mockResolvedValue(true)
        } as never,
        cipher,
        indexKey,
        logger
      )
      await service
        .create(
          'org-1',
          {
            idempotencyKey: 'k-1',
            purchasedOn: '2026-01-01',
            seller: {
              documentType: '13',
              documentNumber: seller.documentNumber,
              name: seller.name
            },
            lines: [{ description: 'x', kind: 'goods', amountCents: 100 }],
            vatWithheldCents: 0,
            operationType: '1',
            expenseClass: '1',
            sector: '1',
            costType: '1'
          } as never,
          { userId: 'u', storeId: 's' }
        )
        .catch(() => undefined)
      if (captured === undefined) throw new Error('the purchase was not written')
      return captured
    }

    it('with the switch on, seals the seller against the id of the row it inserts (format 2)', async () => {
      const bound = new CredentialCipher(key, undefined, { bindStored: true })
      const { id, sealed } = await written(bound)
      expect(isBoundSealed(new Uint8Array(sealed))).toBe(true)
      expect(bound.open(sealed, excludedSubjectSellerAad('org-1', id))).toEqual(seller)
      expect(() => bound.open(sealed, excludedSubjectSellerAad('org-1', 'another'))).toThrow()
    })

    it('with the switch off, still writes the seller bound (the switch no longer decides it)', async () => {
      const { sealed } = await written(new CredentialCipher(key))
      expect(isBoundSealed(new Uint8Array(sealed))).toBe(true)
    })
  })
})
