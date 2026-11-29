import {
  normalizeSellerDocumentNumber,
  sellerDocumentHash,
  sellerIndexKeyIdOf,
  sellerIndexKeyNameOf,
  sellerIndexKeyOf
} from './seller-index'

const OWN_KEY = 'a'.repeat(40)
const OTHER_KEY = 'b'.repeat(40)
const JWT = 'j'.repeat(40)
const ORG = 'org-a'

describe('seller index key', () => {
  it('uses the own key when there is one and names it by itself', () => {
    const key = sellerIndexKeyOf({ jwtSecret: JWT, sellerIndexKey: OWN_KEY })
    expect(key.key).toBe(OWN_KEY)
    expect(key.id).toBe(sellerIndexKeyNameOf(OWN_KEY))
    expect(key.id).toMatch(/^s[0-9a-f]{8}$/)
  })

  it('derives a key from the signing secret only where none is set, and it is not the secret', () => {
    const derived = sellerIndexKeyOf({ jwtSecret: JWT, sellerIndexKey: undefined })
    expect(derived.key).not.toBe(JWT)
    expect(derived.key).toMatch(/^[0-9a-f]{64}$/)
    expect(sellerIndexKeyOf({ jwtSecret: JWT, sellerIndexKey: undefined })).toEqual(derived)
    // A rotated signing secret makes another key, and the id says so (the sweep then sees the rows as old)
    expect(sellerIndexKeyOf({ jwtSecret: 'k'.repeat(40), sellerIndexKey: undefined }).id).not.toBe(
      derived.id
    )
  })

  it('never names two keys alike', () => {
    expect(sellerIndexKeyNameOf(OWN_KEY)).not.toBe(sellerIndexKeyNameOf(OTHER_KEY))
  })
})

describe('seller document hash', () => {
  const key = sellerIndexKeyOf({ jwtSecret: JWT, sellerIndexKey: OWN_KEY })

  it('is the same for the same document however it is written', () => {
    const plain = sellerDocumentHash(ORG, '13', '012345678', key)
    expect(sellerDocumentHash(ORG, '13', '01234567-8', key)).toBe(plain)
    expect(sellerDocumentHash(ORG, '13', ' 0123 4567-8 ', key)).toBe(plain)
    expect(sellerDocumentHash(ORG, '36', 'ab-12', key)).toBe(
      sellerDocumentHash(ORG, '36', 'AB12', key)
    )
  })

  it('tells one organization from another: the same person is two values', () => {
    expect(sellerDocumentHash('org-b', '13', '012345678', key)).not.toBe(
      sellerDocumentHash(ORG, '13', '012345678', key)
    )
  })

  it('takes the type as the provider writes it, with or without the leading zero', () => {
    expect(sellerDocumentHash(ORG, '2', '1', key)).toBe(sellerDocumentHash(ORG, '02', '1', key))
  })

  it('tells one document, one type and one key from another', () => {
    const base = sellerDocumentHash(ORG, '13', '012345678', key)
    expect(sellerDocumentHash(ORG, '13', '012345679', key)).not.toBe(base)
    expect(sellerDocumentHash(ORG, '36', '012345678', key)).not.toBe(base)
    const other = sellerIndexKeyOf({ jwtSecret: JWT, sellerIndexKey: OTHER_KEY })
    expect(sellerDocumentHash(ORG, '13', '012345678', other)).not.toBe(base)
  })

  it('does not run the number into the type', () => {
    expect(sellerDocumentHash(ORG, '1', '30', key)).not.toBe(
      sellerDocumentHash(ORG, '13', '0', key)
    )
  })

  it('has the shape the database checks, and names its key', () => {
    const stored = sellerDocumentHash(ORG, '13', '012345678', key)
    expect(stored).toMatch(/^s[0-9a-f]{8}:[0-9a-f]{64}$/)
    expect(sellerIndexKeyIdOf(stored)).toBe(key.id)
  })

  it('does not carry the number', () => {
    expect(sellerDocumentHash(ORG, '13', '012345678', key)).not.toContain('012345678')
  })
})

describe('shape of a stored value', () => {
  it('knows nothing of anything else', () => {
    expect(sellerIndexKeyIdOf('')).toBeUndefined()
    expect(sellerIndexKeyIdOf('k12345678:' + '0'.repeat(64))).toBeUndefined()
    expect(sellerIndexKeyIdOf('s12345678:' + '0'.repeat(63))).toBeUndefined()
    expect(sellerIndexKeyIdOf('0'.repeat(64))).toBeUndefined()
  })
})

describe('normalization', () => {
  it('drops spaces and hyphens and raises the case', () => {
    expect(normalizeSellerDocumentNumber(' a1-b 2 ')).toBe('A1B2')
  })
})
