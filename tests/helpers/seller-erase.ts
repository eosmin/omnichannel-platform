import pg from 'pg'

import { connectionUrls } from '@platform/core/database-testing'

// What the erasure of a seller leaves in a purchase (empty seal, no hash, the date), done by hand for the suites that test a READER of an erased
// seller. The guard of the immutable table is off inside ONE transaction and on again before the commit, so no other suite ever sees it off.
export async function eraseSellerByHand(purchaseId: string): Promise<void> {
  const hand = new pg.Client({ connectionString: connectionUrls().owner })
  await hand.connect()
  try {
    await hand.query('BEGIN')
    await hand.query('ALTER TABLE excluded_subject_purchases DISABLE TRIGGER USER')
    await hand.query(
      "UPDATE excluded_subject_purchases SET seller_encrypted = decode('', 'hex'), seller_document_hash = NULL, seller_erased_at = now() AT TIME ZONE 'UTC' WHERE id = $1",
      [purchaseId]
    )
    await hand.query('ALTER TABLE excluded_subject_purchases ENABLE TRIGGER USER')
    await hand.query('COMMIT')
  } catch (error) {
    await hand.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await hand.end()
  }
}
