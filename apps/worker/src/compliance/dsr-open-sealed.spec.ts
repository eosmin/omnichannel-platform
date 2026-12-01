import { randomBytes } from 'node:crypto'

import { CredentialCipher, DecryptionError } from '@platform/core/crypto'

import { openSealedForExport } from './dsr-open-sealed'

describe('openSealedForExport', () => {
  const cipher = new CredentialCipher(randomBytes(32))
  const aad = 'customer_fiscal_data.data:store-1:row-1'

  it('opens a value bound to its row, and not with the data of another row', () => {
    const sealed = cipher.seal({ taxId: 'T-1' }, aad)
    expect(openSealedForExport(cipher)(sealed, aad)).toEqual({ taxId: 'T-1' })
    expect(() =>
      openSealedForExport(cipher)(sealed, 'customer_fiscal_data.data:store-1:row-2')
    ).toThrow(DecryptionError)
  })

  it('refuses a value sealed without the data of its row (format 1), even when the data are given', () => {
    const unbound = cipher.seal({ taxId: 'T-1' })
    expect(unbound[0]).toBe(1)
    expect(() => openSealedForExport(cipher)(unbound, aad)).toThrow(DecryptionError)
  })
})
