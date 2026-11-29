import { createHmac } from 'node:crypto'

// The blind index of the seller of a purchase from an excluded subject (Step 7.2, the data requests of a person who is neither a customer nor a
// user). The seller's identity document is sealed with a random nonce, so two seals of one number never match and the only way to find "every
// purchase of this person" would be to open every row of the organization. A keyed hash of the document answers it without opening anything.
//   * Its own key (`SELLER_INDEX_KEY`), never the key of the credentials: that one rotates and the index would lose its rows (the reason a plain
//     hash was rejected in D20b-1); a deployed environment must set it, a laptop or a test run derives one from the signing secret.
//   * Each stored value names its key (`<id>:<hex>`, the id derived from the key itself), so the rows that a rotation left behind are counted
//     without opening any seal, and the same sweep that fills the rows with no hash makes them again under the new key.
//   * The index is what protects nobody by itself: an identity number has a small space, so whoever holds BOTH the column and the key can try
//     every number. The key lives in the environment, never in the database or a backup of it.
export interface SellerIndexKey {
  key: string
  id: string
}

// The label of the key derived from the signing secret (a laptop or a test run): its own, so the signing secret is never the key of anything else
const DERIVED_KEY_LABEL = 'excluded-subject-seller-index-key:v1'
// The label that names a key: domain separation, NOT hardening. It lets whoever holds a row try candidate keys against 32 bits, so what protects
// the key is its entropy (at least 32 characters, `openssl rand -hex 32`, never a phrase a person chose)
const KEY_NAME_LABEL = 'excluded-subject-seller-index-key-name:v1'
// The label of what is hashed: a version of the form of the input, so a change of the normalization is a new label and never a silent mismatch
const INPUT_LABEL = 'seller-document:v2'

export const sellerIndexKeyNameOf = (key: string): string =>
  `s${createHmac('sha256', key).update(KEY_NAME_LABEL).digest('hex').slice(0, 8)}`

export function sellerIndexKeyOf(input: {
  jwtSecret: string
  sellerIndexKey: string | undefined
}): SellerIndexKey {
  const key =
    input.sellerIndexKey ??
    createHmac('sha256', input.jwtSecret).update(DERIVED_KEY_LABEL).digest('hex')
  return { key, id: sellerIndexKeyNameOf(key) }
}

// The number as the person writes it: with or without hyphens and spaces, in either case ("01234567-8" and "012345678" are one document)
export const normalizeSellerDocumentNumber = (documentNumber: string): string =>
  documentNumber.replace(/[\s-]/g, '').toUpperCase()

// The code of the type as the provider writes it: two digits ("2" and "02" are one type)
export const normalizeSellerDocumentType = (documentType: string): string =>
  documentType.trim().padStart(2, '0')

// `<id>:<hex>`. The ORGANIZATION is part of the input: the same person who sold to two organizations has two different values, so a copy of the
// column alone (no key) cannot tell that one person sold to both. The type of the document is part of it too: a number of one kind is not the
// number of another
export function sellerDocumentHash(
  organizationId: string,
  documentType: string,
  documentNumber: string,
  indexKey: SellerIndexKey
): string {
  const digest = createHmac('sha256', indexKey.key)
    .update(
      [
        INPUT_LABEL,
        organizationId,
        normalizeSellerDocumentType(documentType),
        normalizeSellerDocumentNumber(documentNumber)
      ].join('\n')
    )
    .digest('hex')
  return `${indexKey.id}:${digest}`
}

// The shape of a stored value, the same as the check of the database; the key a value names, or undefined for anything else
const STORED_SHAPE = /^(s[0-9a-f]{8}):[0-9a-f]{64}$/
export const sellerIndexKeyIdOf = (stored: string): string | undefined =>
  STORED_SHAPE.exec(stored)?.[1]
