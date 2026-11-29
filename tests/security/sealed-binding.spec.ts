import { randomBytes } from 'node:crypto'

import {
  CredentialCipher,
  DecryptionError,
  LegacySeal,
  SealedPurposes,
  sealedAad
} from '@platform/core/crypto'

// A sealed value is tied to the row and the tenant it was sealed for (Step 7.3-S18): whoever can write to the database cannot copy the value of
// one row into another and have it open there. Proved with the real cipher over the matrix of what can differ: the row, the store (or organization)
// and the column. The database cases of each bound column are in its own suite (tests/api/webhook-delivery.spec.ts for the secrets of the
// webhooks); this one is the rule, whatever the column.
describe('The binding of a sealed value to its row and its tenant', () => {
  const cipher = new CredentialCipher(randomBytes(32), randomBytes(32))
  const refuse = { legacy: LegacySeal.REFUSE }
  const own = sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-A', 'row-1')
  const sealed = cipher.seal({ secret: 's' }, own)

  it('opens only with the data it was sealed for', () => {
    expect(cipher.open(sealed, own, refuse)).toEqual({ secret: 's' })
  })

  it.each([
    ['another row of the same store', sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-A', 'row-2')],
    [
      'the same row id under another store',
      sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-B', 'row-1')
    ],
    ['another row of another store', sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-B', 'row-2')]
  ])('does not open as the value of %s', (_name, other) => {
    expect(() => cipher.open(sealed, other)).toThrow(DecryptionError)
    expect(() => cipher.open(sealed, other, refuse)).toThrow(DecryptionError)
    expect(() => cipher.openRotating(sealed, other, refuse)).toThrow(DecryptionError)
  })

  it('does not open as the value of another column, nor without its data', () => {
    expect(() => cipher.open(sealed, 'plugin.secret:store-A:row-1')).toThrow(DecryptionError)
    expect(() => cipher.open(sealed)).toThrow(DecryptionError)
  })

  it('does not let a value sealed without the data stand in for a bound one when the column refuses them', () => {
    const unbound = cipher.seal({ secret: 's' })
    // The window of the transition: it opens (the sweep of the night binds it) ...
    expect(cipher.open(unbound, own)).toEqual({ secret: 's' })
    // ... and once the column refuses the format, a copy of any unbound value does not open
    expect(() => cipher.open(unbound, own, refuse)).toThrow(DecryptionError)
  })

  it('does not accept a bound value whose format byte was lowered to look like an old one', () => {
    const lowered = Buffer.from(sealed)
    lowered[0] = 1
    expect(() => cipher.open(lowered, own)).toThrow(DecryptionError)
    expect(() => cipher.open(lowered, own, refuse)).toThrow(DecryptionError)
  })
})
