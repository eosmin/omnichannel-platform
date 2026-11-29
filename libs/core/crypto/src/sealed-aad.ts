// The associated data that binds a sealed value to the row, and the tenant, it belongs to (Step 7.3-S18). AES-GCM covers the data in the tag,
// so a value copied to another row, another column or another store or organization does not open there: whoever can write to the database
// cannot pass off the value of one row as the value of another.
//
// The shape is `<purpose>:<scope id>:<row id>`:
//  - the purpose names the column (one constant per column, never a literal at the call site); two columns share a purpose only when the
//    code moves bytes between them on purpose;
//  - the scope id is the tenant that filters the table: the organization when the table carries one, else the store;
//  - the row id is the id of the row that holds the value (chosen before the insert, so the value can be sealed against it).
export const SealedPurposes = {
  // The HMAC secret of a webhook subscription of a store (Webhook.secret)
  WEBHOOK_SECRET: 'webhook.secret',
  // The credentials of a connection of a channel of a store (ChannelConnection.credentials)
  CHANNEL_CONNECTION_CREDENTIALS: 'channel_connection.credentials',
  // The token a person got from a provider while a connection is being made, kept in the cache until the connection is finished (no row: the
  // row id is the id of the session)
  CHANNEL_OAUTH_SESSION: 'channel_oauth.session',
  // The proof of identity a reviewer wrote when opening the request for a seller's data (DataSubjectRequest.sellerIdentityProofSealed)
  DSR_SELLER_PROOF: 'dsr-seller.proof'
} as const
export type SealedPurpose = (typeof SealedPurposes)[keyof typeof SealedPurposes]

const SEPARATOR = ':'

export function sealedAad(purpose: SealedPurpose, scopeId: string, rowId: string): string {
  // An empty id, or one with the separator, would let two different (scope, row) pairs write the same text
  for (const part of [scopeId, rowId]) {
    if (part === '' || part.includes(SEPARATOR)) {
      throw new Error('the associated data of a sealed value needs plain, non-empty ids')
    }
  }
  return [purpose, scopeId, rowId].join(SEPARATOR)
}

// What binds the credentials of a connection of a channel to their row and their store: every writer of the column seals with it and every
// reader opens with it. `connectionRowId` is the id of the row of the connection, not the id of the account at the provider. It lives here, and
// not next to the reader, so that a unit spec of a writer does not load the platform modules (and their env) to get it.
export function channelCredentialsAad(storeId: string, connectionRowId: string): string {
  return sealedAad(SealedPurposes.CHANNEL_CONNECTION_CREDENTIALS, storeId, connectionRowId)
}
