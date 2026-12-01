import { CredentialCipher, SealedWith } from '@platform/core/crypto'

import { openSecret, UnreadableSecret } from './webhook-sending'

// The secret of a webhook opens with the current key, or with the previous one while a rotation of the key is on (Step 7.3-S11c)
describe('openSecret', () => {
  const oldKey = Buffer.alloc(32, 3)
  const newKey = Buffer.alloc(32, 4)
  const AAD = 'webhook.secret:store-1:row-1'

  it('opens a secret sealed with the previous key during the rotation, and not without a previous key', () => {
    const sealed = new CredentialCipher(oldKey).seal({ secret: 'whsec' }, AAD)
    expect(openSecret(new CredentialCipher(newKey, oldKey), sealed, AAD)).toBe('whsec')
    expect(() => openSecret(new CredentialCipher(newKey), sealed, AAD)).toThrow(UnreadableSecret)
    // Sealed without data (format 1) it does not open at all: the column holds none any more
    expect(() =>
      openSecret(
        new CredentialCipher(newKey, oldKey),
        new CredentialCipher(oldKey).seal({ secret: 'x' }),
        AAD
      )
    ).toThrow(UnreadableSecret)
  })

  it('opens a secret sealed with the current key', () => {
    const cipher = new CredentialCipher(newKey, oldKey)
    expect(openSecret(cipher, cipher.seal({ secret: 'whsec' }, AAD), AAD)).toBe('whsec')
    expect(cipher.openRotating(cipher.seal({ secret: 'x' }, AAD), AAD).sealedWith).toBe(
      SealedWith.CURRENT
    )
  })
})
