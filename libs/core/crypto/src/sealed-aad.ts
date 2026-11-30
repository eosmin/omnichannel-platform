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
  // The credentials, and the secret that signs the status pushes, of a connection of a carrier of a store (CarrierConnection)
  CARRIER_CONNECTION_CREDENTIALS: 'carrier_connection.credentials',
  CARRIER_CONNECTION_WEBHOOK_SECRET: 'carrier_connection.webhook_secret',
  // The secret that signs what is sent to the endpoint of a plugin (PluginInstallation.webhookSecret)
  PLUGIN_INSTALLATION_WEBHOOK_SECRET: 'plugin_installation.webhook_secret',
  // The secret that signs the commands to a remote channel: ONE purpose for `commandSecret` and `commandSecretPrevious`, because a rotation copies the
  // bytes of the first to the second inside the same row (`PluginCommandSecretService`). The two secrets of one installation are therefore not told
  // apart from each other (only from every other row, store and column)
  PLUGIN_INSTALLATION_COMMAND_SECRET: 'plugin_installation.command_secret',
  // The request that the public form of the data requests queues for the worker (it lives in the queue only: no row, no tenant, so the purpose alone)
  DSR_INTAKE_JOB: 'dsr_intake.job',
  // The proof of identity a reviewer wrote when opening the request for a seller's data (DataSubjectRequest.sellerIdentityProofSealed)
  DSR_SELLER_PROOF: 'dsr_seller.proof',
  // The tax data of a customer of a store (CustomerFiscalData.dataEncrypted)
  CUSTOMER_FISCAL_DATA: 'customer_fiscal_data.data',
  // The credentials of the issuer of an organization (FiscalIssuer.credentialsEncrypted); the row is the issuer, which is keyed by its organization
  FISCAL_ISSUER_CREDENTIALS: 'fiscal_issuer.credentials',
  // The seller of a purchase from an excluded subject (ExcludedSubjectPurchase.sellerEncrypted)
  EXCLUDED_SUBJECT_PURCHASE_SELLER: 'excluded_subject_purchase.seller',
  // The person who answers for the establishment, written when a contingency is closed (FiscalContingency.responsibleEncrypted)
  FISCAL_CONTINGENCY_RESPONSIBLE: 'fiscal_contingency.responsible',
  // The three sealed values of a fiscal document (FiscalDocument): its receiver, the payload built for the provider and the signed event of a
  // void. One purpose each: the columns are never moved into one another, and a document copies its receiver to another document only
  // through the open-and-seal-again of `copyReceiverFrom` (the new row has its own id)
  FISCAL_DOCUMENT_RECEIVER: 'fiscal_document.receiver',
  FISCAL_DOCUMENT_PAYLOAD: 'fiscal_document.payload',
  FISCAL_DOCUMENT_VOID_EVENT: 'fiscal_document.void_event'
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

// The same for the other columns bound by the switch: one function each, so that no call site writes the purpose
export const carrierCredentialsAad = (storeId: string, connectionId: string): string =>
  sealedAad(SealedPurposes.CARRIER_CONNECTION_CREDENTIALS, storeId, connectionId)
export const carrierWebhookSecretAad = (storeId: string, connectionId: string): string =>
  sealedAad(SealedPurposes.CARRIER_CONNECTION_WEBHOOK_SECRET, storeId, connectionId)
export const pluginWebhookSecretAad = (storeId: string, installationId: string): string =>
  sealedAad(SealedPurposes.PLUGIN_INSTALLATION_WEBHOOK_SECRET, storeId, installationId)
export const pluginCommandSecretAad = (storeId: string, installationId: string): string =>
  sealedAad(SealedPurposes.PLUGIN_INSTALLATION_COMMAND_SECRET, storeId, installationId)
// The job of the intake of a data request has no row and no tenant yet: it is bound to its purpose alone (a sealed address of a column does not pass
// for a job, nor the other way round)
export const dsrIntakeJobAad = (): string => SealedPurposes.DSR_INTAKE_JOB

// The fiscal values (Step 7.3-S18, PR 3). The tax data of a customer is scoped by its store (the table has no organization); the issuer is one
// per organization and its primary key is that organization, so scope and row are the same id.
export const customerFiscalDataAad = (storeId: string, rowId: string): string =>
  sealedAad(SealedPurposes.CUSTOMER_FISCAL_DATA, storeId, rowId)
export const fiscalIssuerCredentialsAad = (organizationId: string): string =>
  sealedAad(SealedPurposes.FISCAL_ISSUER_CREDENTIALS, organizationId, organizationId)

// The two columns of the fiscal area that are scoped by their organization (PR 3-C): the row is the purchase, or the contingency
export const excludedSubjectSellerAad = (organizationId: string, purchaseId: string): string =>
  sealedAad(SealedPurposes.EXCLUDED_SUBJECT_PURCHASE_SELLER, organizationId, purchaseId)
export const fiscalContingencyResponsibleAad = (
  organizationId: string,
  contingencyId: string
): string => sealedAad(SealedPurposes.FISCAL_CONTINGENCY_RESPONSIBLE, organizationId, contingencyId)
// The fiscal documents are scoped by their organization (the table carries it); the row is the id of the document, chosen before the insert
export const fiscalDocumentReceiverAad = (organizationId: string, documentId: string): string =>
  sealedAad(SealedPurposes.FISCAL_DOCUMENT_RECEIVER, organizationId, documentId)
export const fiscalDocumentPayloadAad = (organizationId: string, documentId: string): string =>
  sealedAad(SealedPurposes.FISCAL_DOCUMENT_PAYLOAD, organizationId, documentId)
export const fiscalDocumentVoidEventAad = (organizationId: string, documentId: string): string =>
  sealedAad(SealedPurposes.FISCAL_DOCUMENT_VOID_EVENT, organizationId, documentId)
