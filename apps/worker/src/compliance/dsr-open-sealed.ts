import { type CredentialCipher, REFUSE_FORMAT_1 } from '@platform/core/crypto'

// How the exports of a data request open the fiscal values they read (customer data, receivers, payloads, the seller of a purchase): with the
// data of the row and the refusal of format 1 (Step 7.3-S18, PR 4: the columns hold nothing sealed without it, and a value copied from another row
// must not open). The credentials key is the one being rotated included. One function for the two runners, so one test holds both.
export function openSealedForExport(
  cipher: CredentialCipher
): (sealed: Uint8Array, aad?: string) => Record<string, unknown> {
  return (sealed, aad) => cipher.openRotating(sealed, aad, REFUSE_FORMAT_1).credentials
}
