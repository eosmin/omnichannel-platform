import { createHash, randomBytes } from 'node:crypto'

import {
  DecryptionError,
  DecryptionFailure,
  encrypt,
  failureOf,
  LegacySeal,
  REFUSE_FORMAT_1
} from './aes-gcm'
import { CredentialCipher, SealedWith } from './credential-cipher'

describe('CredentialCipher', () => {
  const cipher = new CredentialCipher(randomBytes(32))

  it('gives back what it sealed', () => {
    const credentials = { accessToken: 'secret-token', nested: { phoneId: '123' } }
    expect(cipher.open(cipher.seal(credentials))).toEqual(credentials)
  })

  it('keeps the secret out of the stored bytes', () => {
    expect(cipher.seal({ accessToken: 'secret-token' }).toString('utf8')).not.toContain(
      'secret-token'
    )
  })

  it('does not open what another key sealed', () => {
    const other = new CredentialCipher(randomBytes(32))
    expect(() => cipher.open(other.seal({ a: 'b' }))).toThrow(DecryptionError)
  })

  it('refuses a sealed value that is not an object', () => {
    // Sealed by hand: a list is not a set of credentials
    const key = randomBytes(32)
    expect(() => new CredentialCipher(key).open(encrypt('[1,2]', key))).toThrow()
  })

  describe('associated data', () => {
    it('opens a bound value only with the data it was sealed with', () => {
      const sealed = cipher.seal({ a: 'b' }, 'store-1:invitation-1')
      expect(cipher.open(sealed, 'store-1:invitation-1')).toEqual({ a: 'b' })
      expect(() => cipher.open(sealed, 'store-1:invitation-2')).toThrow(DecryptionError)
      expect(() => cipher.open(sealed, 'store-2:invitation-1')).toThrow(DecryptionError)
      expect(() => cipher.open(sealed)).toThrow(DecryptionError)
    })

    it('still opens a value sealed before the data existed (format 1), with or without data', () => {
      const key = randomBytes(32)
      const legacy = encrypt('{"a":"b"}', key)
      expect(legacy[0]).toBe(1)
      expect(new CredentialCipher(key).open(legacy)).toEqual({ a: 'b' })
      expect(new CredentialCipher(key).open(legacy, 'store-1:invitation-1')).toEqual({ a: 'b' })
    })

    it('writes format 2 only when it is given data', () => {
      expect(cipher.seal({ a: 'b' }, 'x')[0]).toBe(2)
      expect(cipher.seal({ a: 'b' })[0]).toBe(1)
    })

    it('does not open a bound value whose format byte was lowered to 1', () => {
      const sealed = cipher.seal({ a: 'b' }, 'x')
      sealed[0] = 1
      expect(() => cipher.open(sealed, 'x')).toThrow(DecryptionError)
    })
  })

  describe('why a value did not open (Step 7.3-S11a)', () => {
    const failureOfOpen = (
      open: () => unknown
    ): { failure: DecryptionFailure; message: string } => {
      try {
        open()
      } catch (error) {
        return { failure: failureOf(error), message: (error as Error).message }
      }
      throw new Error('it opened')
    }

    it('says KEY_MISMATCH for another key or an altered value, never with data', () => {
      const other = new CredentialCipher(randomBytes(32))
      const sealed = other.seal({ taxId: 'TAX-SECRET-77' })
      const wrongKey = failureOfOpen(() => cipher.open(sealed))
      expect(wrongKey.failure).toBe(DecryptionFailure.KEY_MISMATCH)
      const altered = Buffer.from(cipher.seal({ taxId: 'TAX-SECRET-77' }))
      altered[altered.length - 20] = (altered[altered.length - 20] ?? 0) ^ 0xff
      const tampered = failureOfOpen(() => cipher.open(altered))
      expect(tampered.failure).toBe(DecryptionFailure.KEY_MISMATCH)
      expect(wrongKey.message + tampered.message).not.toContain('TAX-SECRET')
    })

    it('says ROW_DAMAGED for bytes that are not a sealed value or not credentials', () => {
      expect(failureOfOpen(() => cipher.open(Buffer.from([1, 2, 3]))).failure).toBe(
        DecryptionFailure.ROW_DAMAGED
      )
      const key = randomBytes(32)
      const notObject = failureOfOpen(() => new CredentialCipher(key).open(encrypt('[1,2]', key)))
      expect(notObject.failure).toBe(DecryptionFailure.ROW_DAMAGED)
      const notJson = failureOfOpen(() =>
        new CredentialCipher(key).open(encrypt('TAX-SECRET-77 {', key))
      )
      expect(notJson.failure).toBe(DecryptionFailure.ROW_DAMAGED)
      expect(notJson.message).not.toContain('TAX-SECRET')
    })

    it('says KEY_MISSING when there is no usable key', () => {
      const sealed = cipher.seal({ a: 'b' })
      expect(failureOfOpen(() => new CredentialCipher(Buffer.alloc(0)).open(sealed)).failure).toBe(
        DecryptionFailure.KEY_MISSING
      )
    })
  })

  describe('the open of a rotation (Step 7.3-S11b)', () => {
    const oldKey = randomBytes(32)
    const newKey = randomBytes(32)
    const rotated = new CredentialCipher(newKey, oldKey)

    it('opens with the current key first and says so', () => {
      const sealed = new CredentialCipher(newKey).seal({ taxId: 'T-1' })
      expect(rotated.openRotating(sealed)).toEqual({
        credentials: { taxId: 'T-1' },
        sealedWith: SealedWith.CURRENT
      })
    })

    it('falls back to the previous key and says so, so the value can be sealed again', () => {
      const sealed = new CredentialCipher(oldKey).seal({ taxId: 'T-2' })
      expect(rotated.openRotating(sealed)).toEqual({
        credentials: { taxId: 'T-2' },
        sealedWith: SealedWith.PREVIOUS
      })
      // `open` alone never reaches the previous key: nothing but the rotation job uses it
      expect(() => rotated.open(sealed)).toThrow(DecryptionError)
    })

    it('never seals with the previous key', () => {
      const sealed = rotated.seal({ a: 'b' })
      expect(() => new CredentialCipher(oldKey).open(sealed)).toThrow(DecryptionError)
      expect(new CredentialCipher(newKey).open(sealed)).toEqual({ a: 'b' })
    })

    it('fails closed with key_mismatch when neither key opens the value, and with row_damaged for what is no sealed value at all', () => {
      const stranger = new CredentialCipher(randomBytes(32)).seal({ a: 'b' })
      let failure: unknown
      try {
        rotated.openRotating(stranger)
      } catch (error) {
        failure = failureOf(error)
      }
      expect(failure).toBe(DecryptionFailure.KEY_MISMATCH)
      expect(() => rotated.openRotating(Buffer.from([1, 2, 3]))).toThrow(DecryptionError)
      try {
        rotated.openRotating(Buffer.from([1, 2, 3]))
      } catch (error) {
        expect(failureOf(error)).toBe(DecryptionFailure.ROW_DAMAGED)
      }
    })

    it('without a previous key behaves as open', () => {
      const plain = new CredentialCipher(newKey)
      expect(plain.hasPreviousKey).toBe(false)
      expect(rotated.hasPreviousKey).toBe(true)
      expect(() => plain.openRotating(new CredentialCipher(oldKey).seal({ a: 'b' }))).toThrow(
        DecryptionError
      )
    })
  })
})

describe('CredentialCipher, sealed text with a rotation (Step 7.3-S11c)', () => {
  const oldKey = randomBytes(32)
  const newKey = randomBytes(32)

  it('opens a text sealed with the previous key and says so, opens a current one as current, and the check opens with the current key alone', () => {
    const old = new CredentialCipher(oldKey)
    const rotated = new CredentialCipher(newKey, oldKey)
    const sealedOld = old.sealText('closing@example.com')
    expect(rotated.openTextRotating(sealedOld)).toEqual({
      text: 'closing@example.com',
      sealedWith: SealedWith.PREVIOUS
    })
    const sealedNew = rotated.sealText('closing@example.com')
    expect(rotated.openTextRotating(sealedNew).sealedWith).toBe(SealedWith.CURRENT)
    expect(rotated.openText(sealedNew)).toBe('closing@example.com')
    // The old key never seals, and the current key alone does not open what the old one sealed
    expect(() => rotated.openText(sealedOld)).toThrow(DecryptionError)
  })

  it('throws the failure of the CURRENT key when neither opens the text, and without a previous key does not guess', () => {
    const stranger = new CredentialCipher(randomBytes(32)).sealText('x')
    expect(() => new CredentialCipher(newKey, oldKey).openTextRotating(stranger)).toThrow(
      DecryptionError
    )
    expect(() =>
      new CredentialCipher(newKey).openTextRotating(new CredentialCipher(oldKey).sealText('x'))
    ).toThrow(DecryptionError)
  })

  describe('fingerprint', () => {
    const key = randomBytes(32)
    const label = 'a-label:v1'

    it('is the same for the same text and key, and different for another text', () => {
      const cipher = new CredentialCipher(key)
      expect(cipher.fingerprint(label, 'one password')).toBe(
        cipher.fingerprint(label, 'one password')
      )
      expect(cipher.fingerprint(label, 'one password')).not.toBe(
        cipher.fingerprint(label, 'another password')
      )
      expect(new CredentialCipher(key).fingerprint(label, 'x')).toBe(cipher.fingerprint(label, 'x'))
    })

    it('is keyed: not the plain hash of the text, whatever the text (a guess cannot be tested without the key)', () => {
      const cipher = new CredentialCipher(key)
      for (const text of [
        'one password',
        JSON.stringify(['tax', 'sandbox', [['apiPassword', 'p']]])
      ]) {
        expect(cipher.fingerprint(label, text)).not.toBe(
          createHash('sha256').update(text).digest('hex')
        )
      }
    })

    it('changes with the key and with the label, so two uses never share one', () => {
      const cipher = new CredentialCipher(key)
      expect(new CredentialCipher(randomBytes(32)).fingerprint(label, 'x')).not.toBe(
        cipher.fingerprint(label, 'x')
      )
      expect(cipher.fingerprint('another-label:v1', 'x')).not.toBe(cipher.fingerprint(label, 'x'))
    })

    it('never uses the key that seals as the key of the MAC, and ignores the previous key', () => {
      const withPrevious = new CredentialCipher(key, randomBytes(32))
      expect(withPrevious.fingerprint(label, 'x')).toBe(
        new CredentialCipher(key).fingerprint(label, 'x')
      )
      expect(withPrevious.fingerprint(label, 'x')).toMatch(/^[0-9a-f]{64}$/)
    })
  })
})

describe('CredentialCipher with the refusal of unbound values', () => {
  const current = randomBytes(32)
  const previous = randomBytes(32)
  const aad = 'webhook.secret:store-1:row-1'
  const refuse = { legacy: LegacySeal.REFUSE }

  it('does not open an unbound set of credentials when the caller refuses them, with either key', () => {
    const cipher = new CredentialCipher(current, previous)
    const unboundCurrent = cipher.seal({ secret: 's' })
    const unboundPrevious = new CredentialCipher(previous).seal({ secret: 's' })
    expect(cipher.openRotating(unboundCurrent, aad).credentials).toEqual({ secret: 's' })
    expect(() => cipher.openRotating(unboundCurrent, aad, refuse)).toThrow(DecryptionError)
    expect(() => cipher.openRotating(unboundPrevious, aad, refuse)).toThrow(DecryptionError)
    expect(() => cipher.open(unboundCurrent, aad, refuse)).toThrow(DecryptionError)
  })

  it('does not open an unbound text when the caller refuses it', () => {
    const cipher = new CredentialCipher(current, previous)
    const unbound = cipher.sealText('t')
    expect(cipher.openText(unbound, aad)).toBe('t')
    expect(() => cipher.openText(unbound, aad, refuse)).toThrow(DecryptionError)
    expect(() => cipher.openTextRotating(unbound, aad, refuse)).toThrow(DecryptionError)
  })

  it('opens a bound value, with the previous key too, when the caller refuses unbound ones', () => {
    const cipher = new CredentialCipher(current, previous)
    const boundWithPrevious = new CredentialCipher(previous).seal({ secret: 's' }, aad)
    expect(cipher.openRotating(boundWithPrevious, aad, refuse)).toEqual({
      credentials: { secret: 's' },
      sealedWith: SealedWith.PREVIOUS
    })
    expect(cipher.openTextRotating(cipher.sealText('t', aad), aad, refuse).text).toBe('t')
  })
})

describe('CredentialCipher, the columns bound by the switch (Step 7.3-S18, PR 4)', () => {
  const key = randomBytes(32)
  const aad = 'webhook.secret:store-1:row-1'

  it('is off by default (the switch only turns the nightly sweep on)', () => {
    expect(new CredentialCipher(key).bindingEnabled).toBe(false)
    expect(new CredentialCipher(key, undefined, { bindStored: false }).bindingEnabled).toBe(false)
    expect(new CredentialCipher(key, undefined, { bindStored: true }).bindingEnabled).toBe(true)
  })

  it.each([false, true])(
    'seals bound whatever the switch (%s): a new write opens with REFUSE and format 1 does not',
    bindStored => {
      const cipher = new CredentialCipher(key, undefined, { bindStored })
      const sealed = cipher.sealBindable({ a: 1 }, aad)
      expect(sealed[0]).toBe(2)
      expect(cipher.openRotating(sealed, aad, REFUSE_FORMAT_1).credentials).toEqual({ a: 1 })
      const text = cipher.sealTextBindable('t', aad)
      expect(text[0]).toBe(2)
      expect(cipher.openTextRotating(text, aad, REFUSE_FORMAT_1).text).toBe('t')
      // What was written before (format 1) is the very thing the refusal exists for
      expect(() => cipher.openRotating(cipher.seal({ a: 1 }), aad, REFUSE_FORMAT_1)).toThrow(
        DecryptionError
      )
    }
  )

  it('does not change the seals that are always bound', () => {
    expect(new CredentialCipher(key).seal({ a: 1 }, aad)[0]).toBe(2)
    expect(new CredentialCipher(key).sealText('t', aad)[0]).toBe(2)
  })
})
