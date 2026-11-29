import {
  DecryptionError,
  DecryptionFailure,
  decrypt,
  decryptJson,
  encrypt,
  encryptJson,
  failureOf,
  isBoundSealed,
  LegacySeal,
  parseEncryptionKey,
  sealedFormatOf
} from './aes-gcm'

const KEY = parseEncryptionKey('11'.repeat(32))
const OTHER_KEY = parseEncryptionKey('22'.repeat(32))

describe('aes-gcm', () => {
  it('round-trips text, including non-ASCII', () => {
    const text = '{"token":"abc","nombre":"Año ñandú 日本"}'
    expect(decrypt(encrypt(text, KEY), KEY)).toBe(text)
  })

  it('round-trips the empty string', () => {
    expect(decrypt(encrypt('', KEY), KEY)).toBe('')
  })

  it('never produces the same bytes twice for the same input', () => {
    expect(encrypt('same', KEY).equals(encrypt('same', KEY))).toBe(false)
  })

  it('does not contain the plaintext', () => {
    expect(encrypt('super-secret-value', KEY).toString('utf8')).not.toContain('super-secret-value')
  })

  it('starts with the format version', () => {
    expect(encrypt('x', KEY)[0]).toBe(1)
  })

  it('refuses another key', () => {
    expect(() => decrypt(encrypt('x', KEY), OTHER_KEY)).toThrow(DecryptionError)
  })

  it('refuses altered data in the body, the IV and the tag', () => {
    const original = encrypt('hello world', KEY)
    for (const index of [1, 13, original.length - 1]) {
      const altered = Buffer.from(original)
      altered[index] = (altered[index] ?? 0) ^ 0xff
      expect(() => decrypt(altered, KEY)).toThrow(DecryptionError)
    }
  })

  it('refuses a payload that is too short or has an unknown version', () => {
    expect(() => decrypt(Buffer.alloc(10), KEY)).toThrow('payload too short')
    const unknown = encrypt('x', KEY)
    unknown[0] = 9
    expect(() => decrypt(unknown, KEY)).toThrow('unknown format version')
  })

  it('accepts a plain Uint8Array, as Prisma returns Bytes', () => {
    expect(decrypt(new Uint8Array(encrypt('x', KEY)), KEY)).toBe('x')
  })

  it('parses only a 64 character hex key', () => {
    expect(parseEncryptionKey('ab'.repeat(32))).toHaveLength(32)
    expect(() => parseEncryptionKey('abc')).toThrow('64 hex characters')
    expect(() => parseEncryptionKey('zz'.repeat(32))).toThrow('64 hex characters')
  })

  it('rejects a key of the wrong size', () => {
    expect(() => encrypt('x', Buffer.alloc(16))).toThrow('32 bytes')
    expect(() => decrypt(Buffer.alloc(40), Buffer.alloc(16))).toThrow('32 bytes')
  })

  it('round-trips a JSON value', () => {
    const credentials = { accessToken: 'tok', nested: { ids: [1, 2] } }
    expect(decryptJson(encryptJson(credentials, KEY), KEY)).toEqual(credentials)
  })

  describe('refusing a value sealed without associated data (legacy: refuse)', () => {
    const aad = 'webhook.secret:store-1:row-1'

    it('opens a bound value with its data, and does not refuse it', () => {
      expect(decrypt(encrypt('x', KEY, aad), KEY, aad, { legacy: LegacySeal.REFUSE })).toBe('x')
    })

    it('does not open a format 1 value, even though the default opens it', () => {
      const plain = encrypt('x', KEY)
      expect(decrypt(plain, KEY, aad)).toBe('x')
      expect(decrypt(plain, KEY, aad, { legacy: LegacySeal.ACCEPT })).toBe('x')
      expect(() => decrypt(plain, KEY, aad, { legacy: LegacySeal.REFUSE })).toThrow(DecryptionError)
    })

    it('fails as a mismatch of the key, so it is not taken for a damaged row', () => {
      try {
        decrypt(encrypt('x', KEY), KEY, aad, { legacy: LegacySeal.REFUSE })
        throw new Error('it opened')
      } catch (error) {
        expect(failureOf(error)).toBe(DecryptionFailure.KEY_MISMATCH)
      }
    })

    it('refuses a format 2 value whose byte was lowered to 1 (it cannot pass as an old value)', () => {
      const lowered = encrypt('x', KEY, aad)
      lowered[0] = 1
      expect(() => decrypt(lowered, KEY, aad, { legacy: LegacySeal.REFUSE })).toThrow(
        DecryptionError
      )
      // and the default does not open it either: the tag covers the data it no longer declares
      expect(() => decrypt(lowered, KEY, aad)).toThrow(DecryptionError)
    })

    it('needs the data to check: refusing with none is a mistake of the caller, not an open', () => {
      expect(() =>
        decrypt(encrypt('x', KEY, aad), KEY, undefined, { legacy: LegacySeal.REFUSE })
      ).toThrow('needs the data to check')
    })

    it('does not open the value of one row as the value of another, of another store, or of another column', () => {
      const sealed = encrypt('x', KEY, 'webhook.secret:store-1:row-1')
      for (const other of [
        'webhook.secret:store-1:row-2',
        'webhook.secret:store-2:row-1',
        'plugin.secret:store-1:row-1'
      ]) {
        expect(() => decrypt(sealed, KEY, other, { legacy: LegacySeal.REFUSE })).toThrow(
          DecryptionError
        )
      }
    })
  })

  describe('the format byte', () => {
    it('tells a bound value from a plain one without opening it, and a stray value from both', () => {
      expect(sealedFormatOf(encrypt('x', KEY))).toBe(1)
      expect(sealedFormatOf(encrypt('x', KEY, 'a'))).toBe(2)
      expect(isBoundSealed(encrypt('x', KEY, 'a'))).toBe(true)
      expect(isBoundSealed(encrypt('x', KEY))).toBe(false)
      expect(sealedFormatOf(Buffer.alloc(10))).toBeUndefined()
      const unknown = encrypt('x', KEY)
      unknown[0] = 9
      expect(sealedFormatOf(unknown)).toBeUndefined()
      expect(isBoundSealed(unknown)).toBe(false)
    })
  })
})
