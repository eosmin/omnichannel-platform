import { z } from 'zod'

import { ApiRoutes } from '@platform/core/api'
import {
  FiscalAnnexHeaders,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalDeliveryPending,
  FiscalDeliveryRoute,
  FiscalDeliverySubject,
  FiscalDeliveryStatus,
  FiscalEnvironment,
  FiscalEvidenceKind,
  FiscalHandMeans,
  FiscalIssueOn,
  type FiscalReceiverPatchBody,
  FiscalVoidKind,
  type HandOverFiscalDeliveryInput,
  type PutFiscalIssuerBody,
  type VoidFiscalDocumentBody
} from '@platform/core/domain'

import type { ApiClient } from './api-client'
import { mediaUrlsSchema, type MediaUrlsView } from './media-api'

// The fiscal documents of the organization and their issuer (TDD_18 §8, §12; Step 4B.9b-2). Reading is for fiscal:view; changing the
// issuer, fixing a receiver, retrying, voiding and replacing a document are for fiscal:manage (the api checks it on every call). The api
// answers `{ data }` here. An amount is whole cents of one document (an Int of the database) and a date is an ISO instant. The customer
// data of a document is minimized by the api: the name and the tax id masked, never the full record.

const receiverSchema = z.object({
  name: z.string().nullable(),
  taxIdMasked: z.string().nullable(),
  complete: z.boolean()
})

const documentSchema = z.object({
  id: z.string(),
  storeId: z.string(),
  // Null for the invoice of an excluded subject, which is made for a purchase and not for an order
  orderId: z.string().nullable(),
  purchaseId: z.string().nullable(),
  kind: z.enum(FiscalDocumentKind),
  // A remission note: the guide it backs; null for every other kind
  shipmentId: z.string().nullable(),
  returnId: z.string().nullable(),
  parentDocumentId: z.string().nullable(),
  replacesDocumentId: z.string().nullable(),
  // The newest document that replaces it; null when nobody did
  replacedByDocumentId: z.string().nullable(),
  journalEntryId: z.string().nullable(),
  sequenceNumber: z.number().int(),
  documentType: z.string(),
  status: z.enum(FiscalDocumentStatus),
  providerId: z.string(),
  environment: z.enum(FiscalEnvironment),
  externalNumber: z.string().nullable(),
  currency: z.string(),
  totalCents: z.number().int(),
  taxCents: z.number().int(),
  rejectionReason: z.string().nullable(),
  attempts: z.number().int(),
  // Queued with every attempt spent: only a person moves it
  stuck: z.boolean(),
  // What its state allows a person to do (the permission is the route's; the api decides again on every call and may refuse with a reason)
  allowedActions: z.object({
    editReceiver: z.boolean(),
    retry: z.boolean(),
    void: z.boolean(),
    replace: z.boolean(),
    confirmIssuerChange: z.boolean()
  }),
  voidReason: z.string().nullable(),
  voidedAt: z.string().nullable(),
  issuedAt: z.string().nullable(),
  createdAt: z.string(),
  receiver: receiverSchema
})
export type FiscalDocumentView = z.output<typeof documentSchema>

const documentEnvelopeSchema = z.object({ data: documentSchema })

// What the document was sealed with, read by its own route only: the lines, the tax by rate and the issuer as it was
const detailSchema = z.object({
  orderNumber: z.string(),
  pricesIncludeTax: z.boolean(),
  lines: z.array(
    z.object({
      description: z.string(),
      quantity: z.number().int(),
      unitPriceCents: z.number().int(),
      taxRateBps: z.number().int().nullable(),
      taxCents: z.number().int(),
      totalCents: z.number().int()
    })
  ),
  shippingCents: z.number().int(),
  shippingTaxCents: z.number().int(),
  discountCents: z.number().int(),
  taxBreakdown: z.array(
    z.object({
      taxRateBps: z.number().int().nullable(),
      baseCents: z.number().int(),
      taxCents: z.number().int()
    })
  ),
  issuer: z.object({
    legalName: z.string(),
    taxId: z.string(),
    registrationId: z.string().nullable(),
    address: z.record(z.string(), z.string()),
    activityCode: z.string().nullable(),
    establishmentCode: z.string().nullable(),
    environment: z.enum(FiscalEnvironment)
  }),
  consistent: z.boolean()
})
const documentDetailSchema = documentSchema.extend({ detail: detailSchema })
export type FiscalDocumentDetailView = z.output<typeof documentDetailSchema>
const documentDetailEnvelopeSchema = z.object({ data: documentDetailSchema })

const documentPageSchema = z.object({
  data: z.array(documentSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  // What needs a person, counted over the whole organization: not the page, the filters or the period
  attention: z.object({ rejected: z.number().int(), stuck: z.number().int() })
})
export type FiscalDocumentPageView = z.output<typeof documentPageSchema>

const providerSchema = z.object({
  id: z.string(),
  countryCode: z.string(),
  manifest: z.object({
    documentTypes: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        requiredReceiverFields: z.array(z.string()),
        creditNote: z.boolean().optional(),
        debitNote: z.boolean().optional(),
        remissionNote: z.boolean().optional(),
        purchase: z.boolean().optional()
      })
    ),
    requiredIssuerFields: z.array(z.string()),
    // The names of the credentials the provider reads, never their values
    credentialKeys: z.array(z.string()),
    environments: z.array(z.enum(FiscalEnvironment)),
    // The series the provider numbers its documents in; none declared is one series for the organization
    sequence: z
      .object({
        perDocumentType: z.boolean().optional(),
        perEstablishment: z.boolean().optional(),
        perPointOfSale: z.boolean().optional()
      })
      .optional(),
    // The lists of values the provider's authority defines, by the provider's own name, and which one an issuer field is chosen from
    catalogs: z
      .record(z.string(), z.array(z.object({ code: z.string(), label: z.string() })))
      .optional(),
    issuerFieldCatalogs: z.record(z.string(), z.string()).optional(),
    // Which catalog each coded field of a purchase from an excluded subject is chosen from
    purchaseFieldCatalogs: z.record(z.string(), z.string()).optional(),
    // What an invalidation asks of the person besides the reason; none declared is the reason alone
    voidInputs: z
      .object({
        kinds: z.array(z.enum(FiscalVoidKind)),
        requiresParties: z.boolean(),
        kindsWithReplacement: z.array(z.enum(FiscalVoidKind)).optional(),
        identityCatalog: z.string().optional(),
        reasonMaxLength: z.number().int().positive().optional()
      })
      .optional()
  }),
  // What the provider does while the authority is down, in its own words
  contingency: z.string().nullable(),
  // The annexes of the periodic return it makes (none when it makes none); `purchases` marks the ones made from the receipts of the purchases
  // (an api that does not say it yet is read as one that makes none)
  annexes: z.array(z.object({ id: z.string(), purchases: z.boolean() })).default([])
})
export type FiscalProviderView = z.output<typeof providerSchema>

const issuerSchema = z.object({
  providerId: z.string(),
  legalName: z.string(),
  taxId: z.string(),
  registrationId: z.string().nullable(),
  address: z.record(z.string(), z.unknown()),
  activityCode: z.string().nullable(),
  establishmentCode: z.string().nullable(),
  establishmentType: z.string().nullable(),
  pointOfSaleCode: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  environment: z.enum(FiscalEnvironment),
  issueOn: z.enum(FiscalIssueOn),
  nextSequence: z.number().int(),
  // The credentials are written and never read back: only whether there are some
  credentialsSet: z.boolean(),
  updatedAt: z.string()
})
export type FiscalIssuerView = z.output<typeof issuerSchema>

// A series of correlatives: what it counts and the number the next document of it takes
const seriesSchema = z.object({
  scope: z.record(z.string(), z.string()),
  nextNumber: z.number().int(),
  updatedAt: z.string()
})
export type FiscalSeriesView = z.output<typeof seriesSchema>
const seriesEnvelopeSchema = z.object({ data: z.array(seriesSchema) })

const issuerEnvelopeSchema = z.object({ data: issuerSchema.nullable() })
const savedIssuerEnvelopeSchema = z.object({ data: issuerSchema })
const providersEnvelopeSchema = z.object({ data: z.array(providerSchema) })
const queuedEnvelopeSchema = z.object({ data: z.object({ queued: z.literal(true) }) })

// What the list is narrowed by: a key left out (or empty) is not a filter
export interface FiscalDocumentFilters {
  status?: FiscalDocumentStatus
  orderId?: string
  // The period of the creation of the document, ISO instants, both ends included
  from?: string
  to?: string
}

export async function fetchFiscalSeries(
  client: ApiClient,
  storeId: string,
  signal?: AbortSignal
): Promise<FiscalSeriesView[]> {
  const answer = await client.request(ApiRoutes.fiscal.series, {
    schema: seriesEnvelopeSchema,
    storeId,
    ...(signal === undefined ? {} : { signal })
  })
  return answer.data
}

export async function fetchFiscalProviders(
  client: ApiClient,
  storeId: string,
  signal?: AbortSignal
): Promise<FiscalProviderView[]> {
  const answer = await client.request(ApiRoutes.fiscal.providers, {
    schema: providersEnvelopeSchema,
    storeId,
    signal
  })
  return answer.data
}

// Null while the organization has not set its issuer up (it issues no document yet)
export async function fetchFiscalIssuer(
  client: ApiClient,
  storeId: string,
  signal?: AbortSignal
): Promise<FiscalIssuerView | null> {
  const answer = await client.request(ApiRoutes.fiscal.issuer, {
    schema: issuerEnvelopeSchema,
    storeId,
    signal
  })
  return answer.data
}

export async function putFiscalIssuer(
  client: ApiClient,
  storeId: string,
  body: PutFiscalIssuerBody
): Promise<FiscalIssuerView> {
  const answer = await client.request(ApiRoutes.fiscal.issuer, {
    method: 'PUT',
    body,
    schema: savedIssuerEnvelopeSchema,
    storeId
  })
  return answer.data
}

export function fetchFiscalDocumentPage(
  client: ApiClient,
  storeId: string,
  filters: FiscalDocumentFilters,
  cursor: string | null,
  signal?: AbortSignal
): Promise<FiscalDocumentPageView> {
  const search = new URLSearchParams()
  if (filters.status !== undefined) search.set('status', filters.status)
  if (filters.orderId !== undefined && filters.orderId !== '') {
    search.set('orderId', filters.orderId)
  }
  if (filters.from !== undefined && filters.from !== '') search.set('from', filters.from)
  if (filters.to !== undefined && filters.to !== '') search.set('to', filters.to)
  if (cursor !== null) search.set('cursor', cursor)
  const text = search.toString()
  return client.request(
    text === '' ? ApiRoutes.fiscal.documents.list : `${ApiRoutes.fiscal.documents.list}?${text}`,
    { schema: documentPageSchema, storeId, signal }
  )
}

export async function fetchFiscalDocument(
  client: ApiClient,
  storeId: string,
  id: string,
  signal?: AbortSignal
): Promise<FiscalDocumentDetailView> {
  const answer = await client.request(ApiRoutes.fiscal.documents.byId(encodeURIComponent(id)), {
    schema: documentDetailEnvelopeSchema,
    storeId,
    signal
  })
  return answer.data
}

export async function patchFiscalReceiver(
  client: ApiClient,
  storeId: string,
  id: string,
  body: FiscalReceiverPatchBody
): Promise<FiscalDocumentView> {
  const answer = await client.request(ApiRoutes.fiscal.documents.receiver(encodeURIComponent(id)), {
    method: 'PATCH',
    body,
    schema: documentEnvelopeSchema,
    storeId
  })
  return answer.data
}

// Sends the document again: it goes back to the queue and the provider is asked once more
export async function retryFiscalDocument(
  client: ApiClient,
  storeId: string,
  id: string
): Promise<void> {
  await client.request(ApiRoutes.fiscal.documents.retry(encodeURIComponent(id)), {
    method: 'POST',
    schema: queuedEnvelopeSchema,
    storeId
  })
}

// Irreversible: the invalidation goes to the authority through the provider; the interface asks before it sends this
export async function voidFiscalDocument(
  client: ApiClient,
  storeId: string,
  id: string,
  input: VoidFiscalDocumentBody
): Promise<FiscalDocumentView> {
  const answer = await client.request(ApiRoutes.fiscal.documents.void(encodeURIComponent(id)), {
    method: 'POST',
    body: input,
    schema: documentEnvelopeSchema,
    storeId
  })
  return answer.data
}

// The sale document made again after the one before was voided: a new document with a new number
export async function replaceFiscalDocument(
  client: ApiClient,
  storeId: string,
  id: string
): Promise<FiscalDocumentView> {
  const answer = await client.request(ApiRoutes.fiscal.documents.replace(encodeURIComponent(id)), {
    method: 'POST',
    schema: documentEnvelopeSchema,
    storeId
  })
  return answer.data
}

// The link is put in an anchor by hand: only http(s) is a link (a `javascript:` or `data:` url is refused whoever sent it)
const evidenceEnvelopeSchema = z.object({
  data: mediaUrlsSchema.extend({ url: z.url({ protocol: /^https?$/ }) })
})

// The signed link of one file of evidence of a document: the api makes it short-lived (15 minutes) for a clean file of the organization of
// the document, so it is asked when the person clicks and never kept. The api answers 404 while the file does not exist.
export async function fetchFiscalEvidenceUrls(
  client: ApiClient,
  storeId: string,
  id: string,
  kind: FiscalEvidenceKind
): Promise<MediaUrlsView> {
  const answer = await client.request(
    ApiRoutes.fiscal.documents.evidence(encodeURIComponent(id), encodeURIComponent(kind)),
    { schema: evidenceEnvelopeSchema, storeId }
  )
  return answer.data
}

// A person who checked with the authority of the first issuer that the document is not there says so, with the reason: it is made again with
// the issuer as it is now and queued. HIGH tier: the interface asks before it sends this.
export async function confirmFiscalIssuerChange(
  client: ApiClient,
  storeId: string,
  id: string,
  reason: string
): Promise<void> {
  await client.request(ApiRoutes.fiscal.documents.confirmIssuerChange(encodeURIComponent(id)), {
    method: 'POST',
    body: { reason },
    schema: queuedEnvelopeSchema,
    storeId
  })
}

// How the files of an accepted document reached its receiver (the route and a reason code, never an address) and which files of the receiver
// exist (the two of the document and, once it is voided, the two of its invalidation). `pending`: no delivery row yet (it runs when the document is accepted; the daily check publishes it again if lost).
const deliverySchema = z.object({
  documentId: z.string(),
  // An api that is not updated yet answers with no subject: the delivery is the document's
  subject: z.enum(FiscalDeliverySubject).default(FiscalDeliverySubject.DOCUMENT),
  state: z.enum([FiscalDeliveryPending, ...Object.values(FiscalDeliveryStatus)]),
  route: z.enum(FiscalDeliveryRoute).nullable(),
  reason: z.string().nullable(),
  means: z.enum(FiscalHandMeans).nullable(),
  handedOverAt: z.string().nullable(),
  files: z.array(z.enum(FiscalEvidenceKind))
})
export type FiscalDeliveryView = z.output<typeof deliverySchema>
const deliveryEnvelopeSchema = z.object({ data: deliverySchema })

// `subject`: the files of the document (the default) or those of its invalidation
export async function fetchFiscalDelivery(
  client: ApiClient,
  storeId: string,
  id: string,
  signal?: AbortSignal,
  subject: FiscalDeliverySubject = FiscalDeliverySubject.DOCUMENT
): Promise<FiscalDeliveryView> {
  const answer = await client.request(
    `${ApiRoutes.fiscal.documents.delivery(encodeURIComponent(id))}?subject=${subject}`,
    { schema: deliveryEnvelopeSchema, storeId, signal }
  )
  return answer.data
}

// A person records that they gave the files to the receiver by hand (the download is the route of the evidence). Closes a delivery that
// could not be sent; the api answers 409 for one the system delivered already.
export async function handOverFiscalDelivery(
  client: ApiClient,
  storeId: string,
  id: string,
  body: HandOverFiscalDeliveryInput
): Promise<FiscalDeliveryView> {
  const answer = await client.request(ApiRoutes.fiscal.documents.delivery(encodeURIComponent(id)), {
    method: 'POST',
    body,
    schema: deliveryEnvelopeSchema,
    storeId
  })
  return answer.data
}

// A file of the annexes of the monthly return, as the api wrote it: the bytes are never decoded or changed (the tax authority loads them as
// they are), and `notices` is the raw `X-Annex-Notices` header (`code=count` pairs, counts only) or null. The person takes the file out
// of memory by saving it at once; nothing here keeps it, caches it or logs it, and the id, the year and the month are all the address says.
export interface FiscalAnnexFileView {
  bytes: ArrayBuffer
  notices: string | null
}

export async function fetchFiscalAnnex(
  client: ApiClient,
  storeId: string,
  input: { annexId: string; year: number; month: number },
  signal?: AbortSignal
): Promise<FiscalAnnexFileView> {
  let notices: string | null = null
  const bytes = await client.request(
    `${ApiRoutes.fiscal.annex(encodeURIComponent(input.annexId))}?year=${input.year}&month=${input.month}`,
    {
      // Checked by tag, not by `instanceof`: an ArrayBuffer made in another realm is one too
      schema: z.custom<ArrayBuffer>(
        value => Object.prototype.toString.call(value) === '[object ArrayBuffer]'
      ),
      responseType: 'bytes',
      onResponseHeaders: headers => {
        notices = headers.get(FiscalAnnexHeaders.NOTICES)
      },
      storeId,
      signal
    }
  )
  return { bytes, notices }
}
