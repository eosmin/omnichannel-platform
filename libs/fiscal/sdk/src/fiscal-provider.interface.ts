import type {
  FiscalAnnexInvoiceState,
  FiscalAuthorityProbeOutcome,
  FiscalBatchConsultState,
  FiscalBatchSendOutcome,
  FiscalConsultState,
  FiscalContingencyReportOutcome,
  FiscalDeferOutcome,
  FiscalDocumentKind,
  FiscalEnvironment,
  FiscalOperationCondition,
  FiscalSubmitOutcome,
  FiscalVoidConsultState,
  FiscalVoidKind,
  PaymentMethod,
  TaxTreatment
} from '@platform/core/domain'

// The port of a provider of fiscal documents (TDD_18 §8.1). Core owns the lifecycle, the queue and the link to the ledger; a provider
// package owns everything legal and country-specific: the document types, the format, the signature and the authority's answer.
// Core never sees a signature algorithm, a control number format or an endpoint, and no provider is named outside its own package.

// A field a document type asks of the receiver (the customer), named by the provider in the words of its own manifest
export interface FiscalDocumentTypeDeclaration {
  // Plain data the provider owns (the authority's own name for the document); core stores it and never branches on it
  readonly id: string
  readonly label: string
  // The fields of the receiver this type cannot be built without
  readonly requiredReceiverFields: readonly FiscalReceiverField[]
  // A document of this type cancels (part of) another one: it is the type of the credit note of a return, which `build` picks when it is
  // told the document is one (`FiscalBuildInput.kind`)
  readonly creditNote?: boolean
  // A document of this type charges more on another one: it is the type of the debit note, which `build` picks when it is told the document
  // is one (`FiscalBuildInput.kind`). Never both this and `creditNote`.
  readonly debitNote?: boolean
  // A document of this type backs goods that travel before the document of their sale exists: it is the type of the remission note, which
  // `build` picks when it is told the document is one (`FiscalBuildInput.kind`). It is no sale (it never enters a book of sales) and it
  // cancels nothing. Never together with `creditNote` or `debitNote`.
  readonly remissionNote?: boolean
  // A document of this type is made for a purchase: the issuer is the buyer and the receiver the seller, who issues none. It is the type
  // `build` picks for `FiscalBuildInput.kind` of a purchase. It is never a sale: no book of sales lists it. Never with `creditNote` or
  // `debitNote`.
  readonly purchase?: boolean
}

export type FiscalReceiverField =
  | 'name'
  | 'taxId'
  | 'registrationId'
  | 'address'
  | 'email'
  | 'phone'
  | 'taxpayerType'
  | 'economicActivity'
  | 'documentType'

// What a provider finds wrong in the fiscal data of a customer: the field and a code of the provider's own, never the value
export interface FiscalReceiverProblem {
  readonly field: FiscalReceiverField
  readonly code: string
}

export type FiscalIssuerField =
  | 'legalName'
  | 'taxId'
  | 'registrationId'
  | 'address'
  | 'activityCode'
  | 'establishmentCode'
  | 'establishmentType'
  | 'pointOfSaleCode'
  | 'phone'
  | 'email'

// The coded fields of a purchase from an excluded subject (D20b): the kind of document of the seller, the kind of operation, the class of the
// expense, the sector and the type of cost. Core and the screens know the names of the fields, never the values.
export const FISCAL_PURCHASE_FIELDS = [
  'sellerDocumentType',
  'operationType',
  'expenseClass',
  'sector',
  'costType'
] as const
export type FiscalPurchaseField = (typeof FISCAL_PURCHASE_FIELDS)[number]

// What a correlative counts, declared by the provider (the law of a country says whether a document type, an establishment or a point of
// sale has a series of its own). Core keeps one counter per distinct combination of what is declared here, of the provider and of the
// environment, and hands the next number to `build`; a manifest that declares nothing has one counter for the organization, which is
// how documents were numbered before this existed. Core never reads what the numbers mean: no format, no year, no padding.
export interface FiscalSequenceDeclaration {
  readonly perDocumentType?: boolean
  readonly perEstablishment?: boolean
  readonly perPointOfSale?: boolean
}

export interface FiscalProviderManifest {
  readonly documentTypes: readonly FiscalDocumentTypeDeclaration[]
  readonly requiredIssuerFields: readonly FiscalIssuerField[]
  // The names of the credentials the provider reads (never their values), so the settings screen and the log redaction know them
  readonly credentialKeys: readonly string[]
  readonly environments: readonly FiscalEnvironment[]
  // The scope of the correlative (see `FiscalSequenceDeclaration`). A provider that declares `perDocumentType` must implement
  // `resolveDocumentType`: core asks for the type before it takes the number, and the registry refuses a provider that does not.
  readonly sequence?: FiscalSequenceDeclaration
  // What the provider's authority asks a person for when an accepted document is invalidated. Absent: the reason alone is enough.
  readonly voidInputs?: FiscalVoidInputsDeclaration
  // What the provider's authority lets an issuer do while it cannot be reached (Step 4B.7c-7). Absent: the provider has no deferred model
  // and a document waits in the queue for the authority.
  readonly contingencyMode?: FiscalContingencyDeclaration
  // The event that reports the return of goods of an accepted document without invalidating it. Absent: the provider has none. When present
  // the provider has `buildReturn` and `submitReturn` (the registry refuses one that declares it and has not).
  readonly returnEvent?: FiscalReturnDeclaration
  // The lists of values the provider's authority defines (a kind of establishment, an economic activity, a kind of identity document), by
  // the provider's own name for each list. The settings screen draws a select from one, so a person picks a code instead of typing it and
  // the screen knows no catalog of any country (Step 4B.7c-5).
  readonly catalogs?: Readonly<Record<string, readonly FiscalCatalogOption[]>>
  // Which catalog an issuer field is chosen from; a field with no entry is typed
  readonly issuerFieldCatalogs?: Readonly<Partial<Record<FiscalIssuerField, string>>>
  // Which catalog a coded field of a purchase is chosen from; a field with no entry is typed. Which combinations of the fields are valid stays
  // the provider's to say when the purchase is sent, so a screen draws every option of a list and never copies a table of rules.
  readonly purchaseFieldCatalogs?: Readonly<Partial<Record<FiscalPurchaseField, string>>>
}

// One value of a catalog: the code the provider reads and the words a person reads
export interface FiscalCatalogOption {
  readonly code: string
  readonly label: string
}

// The return event, in the provider's words: its own id (plain data core never branches on, the `documentType` of what `buildReturn` makes)
// and the ids of the document types it may name
export interface FiscalReturnDeclaration {
  readonly eventType: string
  readonly originalTypes: readonly string[]
}

// What comes back of one line of the original document
export interface FiscalReturnLine {
  // The position of the line in `FiscalBuildInput.lines` of the original (0 for the first)
  readonly line: number
  // Units that come back now, and units of this line that earlier return events of the same document reported: both whole numbers. The
  // provider shares the amounts of the line by the running total, so partial returns add up to the line exactly. Which earlier events count,
  // and that nothing comes back twice, is for whoever keeps them.
  readonly quantity: number
  readonly quantityReturnedBefore: number
}

// A return event of ONE accepted document. The amounts are never given: the provider takes them from the document as it was kept, so an
// event never says more than the document did.
export interface FiscalReturnInput {
  // A stable identifier of the event, in the shape of a random UUID (version 4, lowercase): the same on every build and attempt of it
  readonly documentUuid: string
  // The instant the event is dated
  readonly issuedAt: string
  readonly issuer: FiscalIssuerInput
  readonly original: StoredFiscalDocument
  readonly lines: readonly FiscalReturnLine[]
}

// Contingency, in the provider's words: the reasons the authority tells apart (core keeps the one a person picks and never reads it), the
// one that stands for "the authority is down" (the lifecycle uses it when it enters contingency by itself), the time the authority gives to
// send the documents of the lot once the event that reports it was accepted, and how many documents one event takes.
export interface FiscalContingencyDeclaration {
  readonly reasons: readonly string[]
  readonly authorityDownReason: string
  readonly transmitWithinHours: number
  // The time the authority gives to send the event once the situation that kept the documents from being sent has ended. Absent: the
  // authority sets none, and nothing is watched
  readonly reportWithinHours?: number
  // The days a contingency may last before the authority asks for a technical report of it ahead of the event (counted from its start to its
  // end, or to now while it is open). Absent: the authority asks none, and nothing is watched
  readonly technicalReportAfterDays?: number
  readonly maxDocumentsPerEvent: number
  // How the documents of a reported contingency go to the authority: in lots, when it takes them so (D16). Absent: one by one, as any other
  // document. When present the provider has `submitBatch` and `consultBatch` (the registry refuses one that declares it and has not).
  readonly batch?: FiscalBatchDeclaration
  // The authority wants to know who answers for the establishment (the person who ends the contingency gives it)
  readonly requiresResponsible: boolean
}

// The lots the authority takes: how many documents one lot holds and how many lots one contingency may send (core cuts the documents to
// these, never to a number of its own)
export interface FiscalBatchDeclaration {
  readonly maxDocumentsPerBatch: number
  readonly maxBatchesPerContingency: number
}

// What `build` is told when the document is made in contingency: the document is made, signed and kept, and sent after the event
export interface FiscalBuildContingency {
  readonly reason: string
  // What the person wrote about it (the authority takes it for the reason that has no code of its own)
  readonly motive: string | null
}

// The answer to making a document in contingency: signed and kept, or not (a signature that cannot be made means the document is not
// made in contingency either, and nothing is handed to the receiver)
export type DeferResult =
  | {
      readonly outcome: FiscalDeferOutcome.DEFERRED
      // Opaque to core: what the provider keeps with the document (the signed document, its codes); a delivery to the receiver carries it
      readonly providerData?: Readonly<Record<string, unknown>>
    }
  | { readonly outcome: FiscalDeferOutcome.REJECTED; readonly reason: string }
  | { readonly outcome: FiscalDeferOutcome.UNAVAILABLE }

// The event that reports a contingency to the authority: the window and the documents made in it (stored, as they were built)
export interface FiscalContingencyEvent {
  // A stable identifier of the event, in the shape of a random UUID (version 4, lowercase): the same on every attempt to report it
  readonly eventId: string
  readonly reason: string
  readonly motive: string | null
  readonly startedAt: string
  readonly endedAt: string
  readonly documents: readonly StoredFiscalDocument[]
  // Who answers for the establishment, when the manifest says the authority asks
  readonly responsible: FiscalVoidParty | null
}

export type ContingencyReportResult =
  | {
      readonly outcome: FiscalContingencyReportOutcome.ACCEPTED
      // Opaque to core: the seal the authority gave the event, kept with the contingency
      readonly providerData?: Readonly<Record<string, unknown>>
      readonly response?: Readonly<Record<string, unknown>>
      // The instant the authority took the event, from which the window to send the documents runs (ISO 8601)
      readonly receivedAt: string
    }
  | {
      readonly outcome: FiscalContingencyReportOutcome.REJECTED
      readonly reason: string
      readonly response?: Readonly<Record<string, unknown>>
      // Nothing was sent (a credential that is missing, an event that is incomplete)
      readonly neverSent?: true
    }
  | { readonly outcome: FiscalContingencyReportOutcome.UNAVAILABLE }

// What an invalidation asks of the person (Step 4B.7c-4): the screen draws the fields from this, and core passes what was typed on
export interface FiscalVoidInputsDeclaration {
  // The reasons the authority tells apart (the person picks one)
  readonly kinds: readonly FiscalVoidKind[]
  // The authority wants to know who makes the invalidation and who asks for it
  readonly requiresParties: boolean
  // The reasons that name the document that takes the place of the invalidated one (the authority wants it first)
  readonly kindsWithReplacement?: readonly FiscalVoidKind[]
  // The catalog the kind of identity document of the two people is chosen from; absent: typed
  readonly identityCatalog?: string
  // The longest reason the authority takes; the screen counts with it (core's own limit is wider)
  readonly reasonMaxLength?: number
}

// A person who takes part in an invalidation, in the words of the provider's own catalog of identity documents
export interface FiscalVoidParty {
  readonly name: string
  readonly idType: string
  readonly idNumber: string
}

// What a person gives besides the reason. Every part is optional for core; the provider refuses (with a code, nothing sent) what its
// authority requires and is not here.
export interface FiscalVoidDetails {
  readonly kind?: FiscalVoidKind
  readonly responsible?: FiscalVoidParty
  readonly requester?: FiscalVoidParty
  // The accepted document that takes the place of the one invalidated
  readonly replacement?: StoredFiscalDocument
}

// What core hands a provider about the issuer. Credentials are decrypted for the provider's call only and never leave it.
export interface FiscalIssuerInput {
  readonly legalName: string
  readonly taxId: string
  readonly registrationId: string | null
  readonly address: Readonly<Record<string, unknown>>
  readonly activityCode: string | null
  readonly establishmentCode: string | null
  // The kind of establishment and the code of the point of sale the document is made at, in the words of the provider's own manifest
  // (core stores them and never reads them), and the contact of the issuer. Null until the owner sets them: what a provider needs of them
  // is declared in `requiredIssuerFields`.
  readonly establishmentType: string | null
  readonly pointOfSaleCode: string | null
  readonly phone: string | null
  readonly email: string | null
  readonly environment: FiscalEnvironment
}

export interface FiscalIssuerCredentials {
  readonly credentials: Readonly<Record<string, unknown>>
}

export interface IssuerCheck {
  readonly ok: boolean
  // Codes of what is missing or unreadable (a field, a certificate), never a credential value
  readonly problems: readonly string[]
}

export interface FiscalReceiver {
  readonly name: string | null
  readonly taxId: string | null
  readonly registrationId: string | null
  readonly address: Readonly<Record<string, string>> | null
  readonly email: string | null
  readonly phone: string | null
  // The kind of taxpayer and the economic activity, in the words of the provider's own manifest (core stores them and never reads them).
  // Optional: a receiver made before they existed, or for a provider that does not ask for them, leaves them out.
  readonly taxpayerType?: string | null
  readonly economicActivity?: string | null
  // The kind of the identity document of `taxId` (a tax number, a national id, a passport ...), in the words of the provider's manifest
  readonly documentType?: string | null
}

export interface FiscalLine {
  readonly description: string
  readonly quantity: number
  readonly unitPriceCents: number
  // Basis points; null for a line that carries no tax
  readonly taxRateBps: number | null
  readonly taxCents: number
  readonly totalCents: number
  // How the line was taxed when the order was made (the snapshot of the order): taxed, exempt or not subject. Null on a line of an order
  // that predates the snapshot, which carries no tax: the provider decides what that means for its document.
  readonly taxTreatment: TaxTreatment | null
  // What the line is and its unit of measure, in the words of the provider's own manifest. Optional and null until the catalog of the
  // store keeps them: a provider falls back on the default it declares (a unit, goods or services).
  // (a purchase document names it in core's own words, `goods` or `service`, and the provider maps them)
  readonly itemKind?: string | null
  readonly unit?: string | null
}

// How the order was paid, in core's words: the provider maps the method to the catalog of its own
export interface FiscalPayment {
  readonly method: PaymentMethod
  readonly amountCents: number
  // The number of a transfer or a deposit recorded by hand
  readonly reference: string | null
}

// The accepted document that a credit note cancels (part of): what the provider needs to name it, in the words the provider gave it
export interface FiscalCreditedDocument {
  readonly documentType: string
  readonly externalNumber: string
  readonly issuedAt: string
  // Opaque to core: what the provider kept when it accepted the original (generation code, seal ...)
  readonly providerData: Readonly<Record<string, unknown>> | null
}

export interface FiscalBuildInput {
  // The sale, the credit note of a return, a debit note, a remission note or a purchase: the provider picks the type of document by its own
  // rule (a credit note has the type its manifest marks as `creditNote`, a debit note the one it marks as `debitNote`, a remission note the
  // one it marks as `remissionNote`, a purchase the one it marks as `purchase`)
  readonly kind: FiscalDocumentKind
  // Set for a credit note or a debit note, null for the document of a sale
  readonly credited: FiscalCreditedDocument | null
  // Accepted documents of the same order that this one follows and may name, oldest first: the remission notes that backed its goods on their
  // way. They are core's candidates, not a demand: the provider names the ones its authority allows (the same type, within the period it
  // asks, as many as the document takes) and leaves out the rest, because the relation is optional and a sale is never refused for it. Absent
  // or empty: none. Ignored by the notes and the purchase.
  readonly follows?: readonly FiscalCreditedDocument[]
  // The correlative of the organization (the order the documents were made in). Never the number a legal document carries unless the
  // provider declares no scope of its own: see `correlative`.
  readonly sequenceNumber: number
  // The number the provider writes in the document: from the counter its manifest's `sequence` scope names (the next number of that
  // series, kept for this document across every attempt and every submission, so a document refused and corrected keeps its number),
  // or `sequenceNumber` when the manifest declares no scope.
  readonly correlative: number
  // A stable identifier of the document, in the shape of a random UUID (version 4, lowercase), derived from the organization and the
  // document: the same on every attempt, every submission and every build of it, so a document sent again after a refusal is the same
  // document for the authority. A provider that needs another casing or another shape derives it from this one.
  readonly documentUuid: string
  readonly issuedAt: string
  readonly orderNumber: string
  readonly currency: string
  readonly issuer: FiscalIssuerInput
  readonly receiver: FiscalReceiver
  readonly lines: readonly FiscalLine[]
  readonly shippingCents: number
  readonly shippingTaxCents: number
  // What the order took off, once, for the whole document (the tax of the lines is already after it)
  readonly discountCents: number
  readonly totalCents: number
  readonly taxCents: number
  // Whether the unit prices and the shipping fee of the order already hold their tax (the default of a store) or the tax comes on top of
  // them. The amounts of `lines` are the order's own either way: `totalCents` of a line is `quantity x unitPriceCents`, its `taxCents` is
  // inside that amount when this is true.
  readonly pricesIncludeTax: boolean
  // Set when the document is made in contingency (the deferred model): the provider marks it so and the authority takes it after the event
  readonly contingency?: FiscalBuildContingency
  // How it was paid: one entry for the whole order today (the order records one method). The condition is core's reading of the status
  // of the payment, which a provider may refine from `payments`.
  readonly payments: readonly FiscalPayment[]
  readonly condition: FiscalOperationCondition
  // The income tax the buyer withheld from the seller of a purchase document, in cents. **Never defaulted:** a provider refuses a purchase
  // that does not carry it (0 is a figure the caller states, not what is assumed), because a fiscal document with a wrong withholding
  // is a wrong declaration. Ignored by the other kinds. `totalCents` of a purchase is before it and `payments` are what is paid after it
  // (the total minus this figure).
  readonly withheldIncomeTaxCents?: number
}

// What a provider needs to say which type of document a sale or a credit note is: the choice never depends on anything else, so core
// can ask for it before it takes the number of the series of that type
export interface FiscalTypeInput {
  readonly kind: FiscalDocumentKind
  readonly receiver: FiscalReceiver
}

export interface BuiltDocument {
  readonly documentType: string
  // The document as the provider will sign and send it: the legal evidence, kept as it is
  readonly payload: Readonly<Record<string, unknown>>
  // What the receiver's data lacks for this type: not an error of the provider, a thing a person can fix
  readonly missingReceiverFields: readonly FiscalReceiverField[]
}

export interface ProviderContext {
  readonly issuer: FiscalIssuerInput
  readonly credentials: Readonly<Record<string, unknown>>
  // One key per SUBMISSION of a document: it is the same on every attempt of that submission (the retries while the authority is down),
  // so a provider answers a repeated key with the first answer and never makes a second document. A document that was REJECTED and fixed
  // is a new submission and gets a new key, so a provider never answers a corrected document with the cached rejection.
  readonly idempotencyKey: string
  // 1 for the first attempt of the submission
  readonly attempt: number
  // Only for the invalidation of an accepted document: the code and the moment of the event, fixed by core at its FIRST attempt and kept with the
  // document, so that the event a person corrects and sends again is the same event (the authority asks the corrected one to carry the code of the
  // refused one). `at` is an ISO instant: the date, the hour and the deadline of the event are those of that moment, never of the retry. A provider
  // that is given none makes its own from the idempotency key and the clock.
  readonly voidEvent?: { readonly code: string; readonly at: string }
}

// The answer of a submission, one shape per outcome so that what core stores is always complete: an accepted document has its number
// (without it the document could not be voided), a refused one has its code
export type SubmitResult =
  | {
      readonly outcome: FiscalSubmitOutcome.ACCEPTED
      readonly externalNumber: string
      // Opaque to core (generation code, control number, seal ...)
      readonly providerData?: Readonly<Record<string, unknown>>
      // What the authority answered: kept with the document
      readonly response?: Readonly<Record<string, unknown>>
    }
  | {
      readonly outcome: FiscalSubmitOutcome.REJECTED
      // A code, never customer data
      readonly reason: string
      readonly response?: Readonly<Record<string, unknown>>
      // The provider refused it itself and nothing was sent (a credential that is missing, a document that is incomplete): it is not a
      // refusal of the authority, so the attempt is given back and the document reads as one that never left
      readonly neverSent?: true
    }
  // The authority is down or did not answer: the document stays queued
  | { readonly outcome: FiscalSubmitOutcome.UNAVAILABLE }

// The event of an invalidation as the issuer signed and sent it: what the receiver is owed with the seal of the authority (the seal is in the
// answer, `response`). Core seals it and keeps it with the document; it never reads it and never logs it.
export interface VoidEvent {
  // The event as the provider built it (what it signed)
  readonly content: Readonly<Record<string, unknown>>
  // What the authority was sent and signed: the provider's own form (a compact JWS for El Salvador), kept as one string
  readonly signature: string
}

export interface VoidResult {
  readonly voided: boolean
  // Only when THIS call signed the event and the authority accepted it. An invalidation the authority already held (answered by a
  // consultation) has no event of its own to give: none is invented from the answer.
  readonly event?: VoidEvent
  readonly reason?: string
  // True when the AUTHORITY refused the invalidation (the answer is its own), false or absent when the provider stopped before sending
  // anything. Only a refusal of the authority starts the window to correct and send the event again.
  readonly byAuthority?: boolean
  // True when the authority refused the event because of its OWN code (it is repeated, or it is not valid): the event is made again with another
  // code. Any other refusal keeps the code, because the event is corrected and sent again with the one it had.
  readonly eventCodeRefused?: boolean
  readonly response?: Readonly<Record<string, unknown>>
}

export type ConsultResult =
  | {
      readonly state: FiscalConsultState.ACCEPTED
      readonly externalNumber: string
      readonly providerData?: Readonly<Record<string, unknown>>
      readonly response?: Readonly<Record<string, unknown>>
    }
  | {
      readonly state: FiscalConsultState.REJECTED
      readonly reason: string
      readonly response?: Readonly<Record<string, unknown>>
    }
  | { readonly state: FiscalConsultState.UNKNOWN }
  // Only when the authority SAYS it does not hold the document (see `FiscalConsultState.NOT_FOUND`); a provider that cannot tell it from "I do not
  // know" never gives it
  | { readonly state: FiscalConsultState.NOT_FOUND }

export interface VoidConsultResult {
  readonly state: FiscalVoidConsultState
  // What the authority answered: kept as the evidence of the void when the state is VOIDED
  readonly response?: Readonly<Record<string, unknown>>
}

export interface StoredFiscalDocument {
  readonly documentType: string
  readonly externalNumber: string | null
  readonly providerData: Readonly<Record<string, unknown>> | null
  readonly payload: Readonly<Record<string, unknown>>
}

// A lot to send (D16): the documents in the order core keeps them, the same on every call about this lot
export interface FiscalBatchRequest {
  // A stable identifier of the send, in the shape of a random UUID (version 4, lowercase): the same on every attempt to send this lot
  readonly sendId: string
  readonly documents: readonly StoredFiscalDocument[]
}

export type FiscalBatchSendResult =
  | {
      readonly outcome: FiscalBatchSendOutcome.RECEIVED
      // The code the authority gave the lot, with which it is asked about afterwards
      readonly batchCode: string
      readonly response?: Readonly<Record<string, unknown>>
    }
  | {
      readonly outcome: FiscalBatchSendOutcome.REJECTED
      // A code, never customer data
      readonly reason: string
      readonly response?: Readonly<Record<string, unknown>>
      // The provider refused it itself and nothing was sent
      readonly neverSent?: true
    }
  | { readonly outcome: FiscalBatchSendOutcome.UNAVAILABLE }

// The verdict of the authority on ONE document of a lot: `index` is its place in `FiscalBatchRequest.documents`
export type FiscalBatchVerdict = { readonly index: number } & (
  | Extract<SubmitResult, { readonly outcome: FiscalSubmitOutcome.ACCEPTED }>
  | Extract<SubmitResult, { readonly outcome: FiscalSubmitOutcome.REJECTED }>
)

export type FiscalBatchConsultResult =
  | { readonly state: FiscalBatchConsultState.PENDING }
  // Only the documents the authority has decided so far need be in the list; a document with no verdict is asked about again. A provider
  // never repeats an index and never gives one outside the lot.
  | {
      readonly state: FiscalBatchConsultState.DONE
      readonly verdicts: readonly FiscalBatchVerdict[]
    }
  | { readonly state: FiscalBatchConsultState.UNAVAILABLE }

// The invalidated document as the provider needs it to draw what the receiver is owed: its type and number, the event of the
// invalidation as the issuer signed it, and what the authority answered to it (where its seal is). Nothing is rebuilt: a void with no event of
// our own (the authority already held it) has none of these to give, and is never drawn.
export interface StoredVoidedDocument extends Omit<StoredFiscalDocument, 'payload'> {
  readonly voidEvent: VoidEvent
  readonly voidResponse: Readonly<Record<string, unknown>> | null
}

export interface ContingencyPolicy {
  // What a person reads about what the provider does while the authority is down (the queue keeps the document and retries)
  readonly description: string
}

// What a provider hands back to be shown to the receiver of a document (the graphic representation of a tax authority that asks for
// one): a model of plain text and numbers, never a layout. Core draws it as a PDF without knowing what any field means. Every text is
// already the provider's own words (the names of the fields are the authority's, written in the language of the document).
export interface FiscalRepresentationRow {
  readonly label: string
  readonly value: string
}

export interface FiscalRepresentationSection {
  readonly heading: string
  readonly rows: readonly FiscalRepresentationRow[]
}

export interface FiscalRepresentationTable {
  readonly columns: readonly string[]
  // Columns that hold an amount are aligned to the right
  readonly numericColumns: readonly number[]
  // The column that takes the room the others leave (the description of an item)
  readonly wideColumn: number
  readonly rows: readonly (readonly string[])[]
}

// The file the receiver is given next to the picture, exactly as the authority defines it
export interface FiscalDeliveryFile {
  readonly filename: string
  readonly content: Readonly<Record<string, unknown>>
}

// The paper a representation is drawn for when it is not a sheet: a roll of this width, each page as tall as what it holds. A
// provider says it per document; what the country asks of the paper is the provider's to know.
export interface FiscalRollPaper {
  readonly widthMm: number
}

export interface FiscalRepresentation {
  // Absent: a sheet of letter size
  readonly roll?: FiscalRollPaper
  readonly title: string
  // What the files of the document are named, without the extension (the authority names them by the code of generation)
  readonly name: string
  // Lines shown in a band on top (for instance that a document of a test environment has no legal value); empty when there is none
  readonly notices: readonly string[]
  readonly sections: readonly FiscalRepresentationSection[]
  readonly table: FiscalRepresentationTable | null
  // The summary, drawn after the table
  readonly totals: readonly FiscalRepresentationRow[]
  // Free lines after the totals (the amount in words, observations)
  readonly footnotes: readonly FiscalRepresentationRow[]
  // The address the code the receiver scans leads to; null when the authority has none
  readonly qrUrl: string | null
  // The file of the document as the authority defines it (the receiver is given it with the picture); null when it has none
  readonly file: FiscalDeliveryFile | null
}

// The files a tax authority asks with the periodic return (the annexes of a monthly declaration), made by the provider from the documents
// it kept. Core never reads a column of one: it hands over the accepted and voided documents of a month and gives back the file. The
// month is a calendar month in the civil time of the provider's country, which only the provider knows: core passes the documents around
// the month and the provider decides which ones belong to it.
export interface FiscalAnnexPeriod {
  readonly year: number
  // 1 to 12
  readonly month: number
}

export interface FiscalAnnexDocument extends StoredFiscalDocument {
  readonly issuedAt: Date
  // Set when the document was voided (the invalidation was accepted)
  readonly voidedAt: Date | null
}

// What the receipt of a purchase gives the annex of purchases: what the ledger kept of the money (split by the tax of its lines, in whole
// cents) and the supplier's document as it was written. Core only reads it; which month it belongs to and which column holds what is the
// provider's. The days are plain calendar days (YYYY-MM-DD).
export interface FiscalAnnexPurchase {
  readonly receiptId: string
  readonly receivedOn: string
  readonly supplierName: string
  readonly supplierTaxId: string | null
  // The number the supplier printed, or null
  readonly documentNumber: string | null
  readonly taxCreditable: boolean
  // The lines that carry tax: their base and their tax; the lines that carry none: their base
  readonly taxedBaseCents: number
  // How many lines carry tax: each line's tax is rounded on its own, so the tax of the receipt may differ from the share of the whole base
  readonly taxedLines: number
  readonly taxCents: number
  readonly exemptBaseCents: number
  readonly document: FiscalPurchaseDocumentInput
}

// What a purchase from an excluded subject gives the annex 5 (D20b-2): the seller as the sealed copy was OPENED (the number of the document and
// the name: personal data that only the file carries), the day, the amounts and the codes as the person wrote them. Core only reads it; which month
// it belongs to and which column holds what is the provider's.
// The invoice `14` of a purchase as the annex 5 needs it (D20c-2): only the seal and the code of generation, picked by the provider from what
// the document kept. Nothing else of the document goes here: the document holds the seller, and this travels to a pure function
export interface FiscalAnnexExcludedSubjectInvoice {
  readonly state: FiscalAnnexInvoiceState
  readonly seal: string | null
  readonly generationCode: string | null
  // When the document was issued (the column the document keeps in the clear, never read from its sealed copy); null when it has none
  readonly issuedAt: Date | null
  // True while a substitute of the invoice was made first (and accepted or on its way) and the original is not invalidated yet: the data above
  // are the original's, the one the authority still holds as valid
  readonly replacementPending?: boolean
}

export interface FiscalAnnexExcludedSubjectPurchase {
  readonly purchaseId: string
  // The day of the purchase (YYYY-MM-DD), a plain calendar day
  readonly purchasedOn: string
  readonly sellerDocumentType: string
  readonly sellerDocumentNumber: string
  readonly sellerName: string
  readonly documentSeries: string | null
  readonly generationCode: string | null
  // The live invoice `14` made from the record, if any: the source of the seal and the code when the person typed none
  readonly invoice: FiscalAnnexExcludedSubjectInvoice
  readonly amountCents: number
  readonly vatWithheldCents: number
  readonly operationType: string
  readonly expenseClass: string
  readonly sector: string
  readonly costType: string
}

export interface FiscalAnnexFile {
  // What was left out of the file on purpose and how many, by a code of core (a count, never a row); absent when nothing was
  readonly notices?: Readonly<Record<string, number>>
  readonly id: string
  // The name the file is downloaded with, extension included
  readonly filename: string
  // The rows of the file (a count: the audit says how many rows left, never which)
  readonly rows: number
  readonly content: string
}

// A month whose annex cannot be made without guessing (a document that lacks what the file needs): the file is refused, never made
// with a hole, because a declaration with a wrong figure is worse than none. The code carries no data of the document.
export class FiscalAnnexError extends Error {
  // `refs` are the ids (of a receipt) the cause names, so the staff can find them; never a name, a number or a figure
  constructor(
    readonly code: string,
    readonly refs: readonly string[] = []
  ) {
    super(code)
    this.name = 'FiscalAnnexError'
  }
}

// The supplier's document of a purchase as a person writes it (D4b): the codes are the provider's catalogs, core only carries them. The
// provider says what is wrong in them (the class of the document against its type, the code of generation of an electronic one, the
// classification of the cost for the income tax), so no code of a country is written in core.
export interface FiscalPurchaseDocumentInput {
  // The days (YYYY-MM-DD) the supplier issued it and the goods arrived: plain calendar days, never an instant
  readonly issuedOn: string
  readonly receivedOn: string
  readonly documentClass: string
  readonly documentType: string
  readonly generationCode: string | null
  // The number the supplier printed on the document, or null
  readonly documentNumber: string | null
  // internal, internation, import_goods or import_services
  readonly origin: string
  readonly expenseClass: string
  readonly sector: string
  readonly costType: string
}

// A purchase from an excluded subject as a person writes it (D20b): the seller's document, the day, what was paid and the VAT withheld, and the
// classification of the cost or expense. The codes are the provider's catalogs; the provider says what is wrong in them.
export interface FiscalExcludedSubjectPurchaseInput {
  readonly purchasedOn: string
  readonly sellerDocumentType: string
  readonly sellerDocumentNumber: string
  readonly documentSeries: string | null
  readonly generationCode: string | null
  readonly amountCents: number
  readonly vatWithheldCents: number
  readonly operationType: string
  readonly expenseClass: string
  readonly sector: string
  readonly costType: string
}

export interface FiscalAnnexExporter {
  // The ids of the annexes it makes
  readonly ids: readonly string[]
  // Pure: the file of one annex for the period; null for an id it does not make
  build(
    id: string,
    period: FiscalAnnexPeriod,
    documents: readonly FiscalAnnexDocument[]
  ): FiscalAnnexFile | null
  // The ids of the annexes made from the purchases of the month (a subset of `ids`): core reads the receipts for them, not the documents
  readonly purchaseIds?: readonly string[]
  // Pure, required when `purchaseIds` has any: the file of one annex of purchases; null for an id it does not make
  buildPurchases?(
    id: string,
    period: FiscalAnnexPeriod,
    purchases: readonly FiscalAnnexPurchase[]
  ): FiscalAnnexFile | null
  // The ids of the annexes made from the purchases from an excluded subject (a subset of `ids`, apart from `purchaseIds`)
  readonly excludedSubjectIds?: readonly string[]
  // Pure, required when `excludedSubjectIds` has any: the file of one such annex; null for an id it does not make
  buildExcludedSubjectPurchases?(
    id: string,
    period: FiscalAnnexPeriod,
    purchases: readonly FiscalAnnexExcludedSubjectPurchase[]
  ): FiscalAnnexFile | null
  // Pure, optional: the seal of reception and the code of generation of an ACCEPTED invoice of an excluded subject, picked from what the
  // document kept (`providerData`, which may hold the signed document and so the seller: only the two values leave) and the stable id core
  // gave it (`documentUuid`). A value it cannot read or that disagrees is null, and the annex refuses the month by the purchase.
  excludedSubjectInvoiceReference?(
    providerData: Readonly<Record<string, unknown>> | null,
    documentUuid: string
  ): { readonly seal: string | null; readonly generationCode: string | null }
}

export interface FiscalDocumentProvider {
  readonly id: string
  readonly countryCode: string
  readonly manifest: FiscalProviderManifest
  // Credentials and certificate readable and the issuer fields present; never reaches the authority with a real document
  validateIssuer(
    issuer: FiscalIssuerInput,
    credentials: FiscalIssuerCredentials
  ): Promise<IssuerCheck>
  // Pure, optional: what is wrong in the fiscal data of a customer, by the rules of the provider (the format of a tax id, the values a kind
  // of taxpayer may take). Core calls it when a person saves the data of a customer, so the format of a country is never core's. A
  // provider without it accepts any value within core's limits. A problem of `taxId` must depend only on `taxId` and `documentType`: core
  // does not judge a tax id again when only another field changes.
  validateReceiver?(receiver: FiscalReceiver): readonly FiscalReceiverProblem[]
  // Pure, optional: whether a tax id written for a party that is not a receiver (a supplier) has the shape the country of the provider
  // uses, as its document shows it. Core calls it when a person writes one; a provider without it accepts any value within core's limits. The answer must depend on the value alone.
  validatePartyTaxId?(taxId: string): boolean
  // Pure, optional: what is wrong in the supplier's document of a purchase, as codes of the provider (an empty list when it is right). Core calls
  // it when a person writes the document of a receipt. A provider without it accepts any value within core's limits.
  validatePurchaseDocument?(input: FiscalPurchaseDocumentInput): readonly string[]
  // Pure, optional: the same for a purchase from an excluded subject (D20b), as codes of core's `ExcludedSubjectProblems`.
  validateExcludedSubjectPurchase?(input: FiscalExcludedSubjectPurchaseInput): readonly string[]
  // Pure, required when the manifest declares `sequence.perDocumentType`: the id of the type `build` will pick for this sale. It must
  // answer exactly what `build` puts in `BuiltDocument.documentType` for the same kind and receiver (the contract suite checks it).
  resolveDocumentType?(input: FiscalTypeInput): string
  // Pure, optional: what the receiver is shown of an ACCEPTED document, made only from the document as it was kept (its built payload and
  // the data the provider wrote when the authority accepted it), so the same document always gives the same representation, whatever
  // changes later in the order or the issuer. Null for a type the provider has no representation for. A provider without it has none.
  represent?(doc: StoredFiscalDocument): FiscalRepresentation | null
  // Pure, optional: what the receiver is owed when the document is VOIDED (the event of the invalidation, drawn and as the authority defines its
  // file), made only from the document and the event as they were kept, so it is always the same. Null when the provider cannot make a
  // complete one (the event or the seal is not what it needs): an incomplete file is never made. A provider without it has none.
  representVoid?(doc: StoredVoidedDocument): FiscalRepresentation | null
  // Optional: the annexes of the periodic return of the provider's country, made from the documents of a month (see `FiscalAnnexExporter`).
  readonly annexes?: FiscalAnnexExporter
  // Pure: the sale and the issuer become the document (the choice of the type is the provider's rule)
  build(input: FiscalBuildInput): Promise<BuiltDocument>
  // Sign, send, return the answer. The same ProviderContext.idempotencyKey never makes two documents.
  submit(built: BuiltDocument, ctx: ProviderContext): Promise<SubmitResult>
  // The state of a document the provider may or may not have received (a submission that timed out): asked before a second submission
  consult(built: BuiltDocument, ctx: ProviderContext): Promise<ConsultResult>
  // The invalidation event of an accepted document
  void(
    doc: StoredFiscalDocument,
    reason: string,
    ctx: ProviderContext,
    details?: FiscalVoidDetails
  ): Promise<VoidResult>
  // Whether the authority has an accepted document invalidated already: asked before a void is sent (the invalidation may have been made
  // elsewhere, or by an earlier request whose answer was lost) and after a void that got no answer. Optional: a provider that cannot tell
  // leaves it out and core goes by the answer of `void` alone.
  consultVoid?(doc: StoredFiscalDocument, ctx: ProviderContext): Promise<VoidConsultResult>
  // Pure, optional: the last instant (ISO 8601) at which the authority still accepts the invalidation of this ACCEPTED document, from what was
  // kept of it, or null when it cannot be told (the hour of the seal was not kept, the rule needs a list that is missing). Core uses it to tell
  // a person how long they have; it never refuses a void by it (the authority has the last word). A provider without it gives no deadline.
  voidDeadline?(doc: StoredFiscalDocument): string | null
  readonly contingency?: ContingencyPolicy
  // Signs a document built in the deferred model and says whether it can be kept for the report (Step 4B.7c-7). Sends nothing. Required
  // when the manifest declares `contingencyMode`.
  deferDocument?(built: BuiltDocument, ctx: ProviderContext): Promise<DeferResult>
  // Reports a contingency with the documents made in it (Step 4B.7c-7). It is idempotent by `event.eventId`: an event the authority took
  // already (an answer that was lost) is answered with what the authority holds (ACCEPTED, the seal and the instant it took it), never as a
  // refusal, because core asks again after a call that got no answer and a refusal would leave the lot held for good.
  // Required when the manifest declares `contingencyMode`; the registry refuses a provider that declares one and cannot report it.
  reportContingency?(
    event: FiscalContingencyEvent,
    ctx: ProviderContext
  ): Promise<ContingencyReportResult>
  // Pure: the accepted document and what comes back of it become the return event (`documentType` is the `eventType` of the manifest). It
  // throws a code when the event cannot be made right. Required when the manifest declares `returnEvent`.
  buildReturn?(input: FiscalReturnInput): Promise<BuiltDocument>
  // Signs and sends a built return event. ACCEPTED carries as `externalNumber` the identifier the authority knows the event by. A provider
  // never answers ACCEPTED without the authority's own proof of it. Required when the manifest declares `returnEvent`.
  submitReturn?(built: BuiltDocument, ctx: ProviderContext): Promise<SubmitResult>
  // Sends a lot of the documents of a reported contingency (D16). Idempotent by `request.sendId`: a lot the authority took already (its answer was
  // lost) is answered with the code it holds, never as a second lot. Required when the manifest declares `contingencyMode.batch`.
  submitBatch?(request: FiscalBatchRequest, ctx: ProviderContext): Promise<FiscalBatchSendResult>
  // How a lot the authority took went (D16): asked with the code and the same documents, in the same order, as were sent.
  consultBatch?(
    batchCode: string,
    request: FiscalBatchRequest,
    ctx: ProviderContext
  ): Promise<FiscalBatchConsultResult>
  // Whether the authority answers a fresh call, asked every few minutes while a contingency is open (D2c). It must reach the authority (a
  // cached token proves nothing), send no document, and never repeat a login the authority refused. Optional: a provider that leaves it out
  // is never probed and its contingencies end only by a person.
  probeAuthority?(ctx: ProviderContext): Promise<FiscalAuthorityProbeOutcome>
}
