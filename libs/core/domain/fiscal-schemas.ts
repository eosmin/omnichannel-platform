import { z } from 'zod'

import { isoDateTimeSchema } from './calendar-schemas'
import { FiscalDocumentStatus } from './finance-constants'
import {
  FiscalCustomerDataLimits,
  FiscalEnvironment,
  FiscalDeliverySubject,
  FiscalHandMeans,
  FiscalIssueOn,
  FiscalContingencyLimits,
  FiscalLimits,
  FiscalTicketBatchLimits,
  FiscalVoidKind
} from './fiscal-constants'
import { PURCHASE_RECTIFICATION_REASONS } from './purchase-constants'
import { lowercasedUuidSchema, queryIntSchema, singleLineText } from './validation'

// The bodies and the query of the fiscal routes (TDD_18 §8, §12). They live here, not in the api, so the web form that sends one is
// tested against the very schema that reads it (the purchases do the same).

// The longest text each field of the issuer and of a receiver takes: the forms count with them and the schemas below enforce them
export const FiscalFieldLimits = {
  NAME: 200,
  TAX_ID: 40,
  REGISTRATION_ID: 40,
  EMAIL: 200,
  PHONE: 40,
  CODE: 40,
  PROVIDER_ID: 64,
  ADDRESS_KEY: 40,
  ADDRESS_VALUE: 200,
  ADDRESS_MAX_FIELDS: 12,
  CREDENTIAL_KEY: 64,
  CREDENTIAL_VALUE: 8000
} as const

const text = (max: number) => singleLineText(max, 1)

export const fiscalIdSchema = lowercasedUuidSchema

// What a provider reads from an address: short lines of text keyed by the provider's own field names
export const fiscalAddressSchema = z
  .record(
    z.string().min(1).max(FiscalFieldLimits.ADDRESS_KEY),
    text(FiscalFieldLimits.ADDRESS_VALUE)
  )
  .refine(value => Object.keys(value).length <= FiscalFieldLimits.ADDRESS_MAX_FIELDS, {
    message: 'too many address fields'
  })

export const putFiscalIssuerSchema = z
  .object({
    providerId: text(FiscalFieldLimits.PROVIDER_ID),
    legalName: text(FiscalFieldLimits.NAME),
    taxId: text(FiscalFieldLimits.TAX_ID),
    // The registration, the activity and the establishment code, the kind of establishment, the point of sale and the contact of the issuer:
    // a field left out keeps the stored one, a field sent as null clears it, so a client that does not send them never wipes them
    registrationId: text(FiscalFieldLimits.REGISTRATION_ID).nullable().optional(),
    address: fiscalAddressSchema,
    activityCode: text(FiscalFieldLimits.CODE).nullable().optional(),
    establishmentCode: text(FiscalFieldLimits.CODE).nullable().optional(),
    establishmentType: text(FiscalFieldLimits.CODE).nullable().optional(),
    pointOfSaleCode: text(FiscalFieldLimits.CODE).nullable().optional(),
    phone: text(FiscalFieldLimits.PHONE).nullable().optional(),
    email: text(FiscalFieldLimits.EMAIL).nullable().optional(),
    environment: z.enum(FiscalEnvironment),
    // Absent keeps the one stored (a new issuer starts at delivered): a change that does not name it must not change when the documents are made
    issueOn: z.enum(FiscalIssueOn).optional(),
    // The correlative of the next document; it only moves forward
    nextSequence: z.number().int().min(1).max(FiscalLimits.MAX_SEQUENCE).optional(),
    // Written, never read back
    credentials: z
      .record(
        z.string().min(1).max(FiscalFieldLimits.CREDENTIAL_KEY),
        z.string().min(1).max(FiscalFieldLimits.CREDENTIAL_VALUE)
      )
      .optional()
  })
  .strict()
export type PutFiscalIssuerBody = z.output<typeof putFiscalIssuerSchema>

export const listFiscalDocumentsQuerySchema = z
  .object({
    status: z.enum(FiscalDocumentStatus).optional(),
    orderId: lowercasedUuidSchema.optional(),
    // The correlative of the last document of the previous page
    cursor: z
      .string()
      .regex(/^\d{1,10}$/)
      .refine(value => Number(value) <= FiscalLimits.MAX_SEQUENCE, { message: 'not a correlative' })
      .optional(),
    limit: queryIntSchema(1, FiscalLimits.LIST_MAX_PAGE_SIZE).default(FiscalLimits.LIST_PAGE_SIZE),
    // The period of the creation of the document, both ends included, as ISO instants (the screen sends the start and the end of the day
    // of the person's own time zone)
    from: isoDateTimeSchema({ offset: true }).optional(),
    to: isoDateTimeSchema({ offset: true }).optional()
  })
  .refine(
    value =>
      value.from === undefined ||
      value.to === undefined ||
      new Date(value.from).getTime() <= new Date(value.to).getTime(),
    { message: 'the period ends before it starts', path: ['to'] }
  )
export type ListFiscalDocumentsQuery = z.output<typeof listFiscalDocumentsQuerySchema>

// Fields sent as null are removed from the receiver; a field left out stays
export const fiscalReceiverPatchSchema = z
  .object({
    name: text(FiscalFieldLimits.NAME).nullable(),
    taxId: text(FiscalFieldLimits.TAX_ID).nullable(),
    registrationId: text(FiscalFieldLimits.REGISTRATION_ID).nullable(),
    email: text(FiscalFieldLimits.EMAIL).nullable(),
    phone: text(FiscalFieldLimits.PHONE).nullable(),
    // The kind of taxpayer and the economic activity, in the words of the provider's own manifest
    taxpayerType: text(FiscalCustomerDataLimits.ID_MAX_LENGTH).nullable(),
    economicActivity: text(FiscalCustomerDataLimits.VALUE_MAX_LENGTH).nullable(),
    // The kind of identity document of `taxId`, in the words of the provider's own manifest
    documentType: text(FiscalCustomerDataLimits.ID_MAX_LENGTH).nullable(),
    address: fiscalAddressSchema.nullable()
  })
  .partial()
  .strict()
  .refine(value => Object.keys(value).length > 0, { message: 'nothing to change' })
export type FiscalReceiverPatchBody = z.output<typeof fiscalReceiverPatchSchema>

// A person's reason for a decision they sign (a void, an issuer change): one line, the same rule and the same limit for both
const fiscalReasonBodySchema = z
  .object({ reason: text(FiscalLimits.VOID_REASON_MAX_LENGTH) })
  .strict()

// A person of an invalidation: who makes it and who asks for it (a provider whose authority wants them declares it in its manifest)
const voidPartySchema = z
  .object({
    name: text(FiscalLimits.VOID_PARTY_NAME_MAX_LENGTH),
    // The kind of identity document, in the words of the provider's own catalog
    idType: text(FiscalFieldLimits.CODE),
    idNumber: text(FiscalLimits.VOID_PARTY_ID_MAX_LENGTH)
  })
  .strict()
export type VoidPartyBody = z.output<typeof voidPartySchema>

export const voidFiscalDocumentSchema = z
  .object({
    reason: text(FiscalLimits.VOID_REASON_MAX_LENGTH),
    // Absent: the provider's default (a document with no kind is the free reason alone)
    kind: z.enum(FiscalVoidKind).optional(),
    responsible: voidPartySchema.optional(),
    requester: voidPartySchema.optional(),
    // The accepted document that takes the place of this one (the authority wants it first for a correction)
    replacementDocumentId: fiscalIdSchema.optional(),
    // Invalidating the invoice of an excluded subject (kind `purchase`) of a record that an exported annex held is a rectification: the
    // reason of a closed list, for who holds the fiscal permission of every store. Ignored for the other kinds, which never ask for it
    rectification: z.strictObject({ reason: z.enum(PURCHASE_RECTIFICATION_REASONS) }).optional()
  })
  .strict()
export type VoidFiscalDocumentBody = z.output<typeof voidFiscalDocumentSchema>

// The shipments whose tickets are put in one file, in the order of the pages, each named once
export const fiscalTicketBatchSchema = z.strictObject({
  shipmentIds: z
    .array(lowercasedUuidSchema)
    .min(1)
    .max(FiscalTicketBatchLimits.MAX_SHIPMENTS)
    .refine(ids => new Set(ids).size === ids.length, { message: 'an id appears twice' })
})
export type FiscalTicketBatchBody = z.output<typeof fiscalTicketBatchSchema>

// A person records that they gave the files of an accepted document, or of its invalidation (`subject`, the document's by default), to its
// receiver by hand (the files are downloaded by the route of the evidence): how, and nothing of the receiver
export const handOverFiscalDeliverySchema = z
  .object({
    means: z.enum(FiscalHandMeans),
    subject: z.enum(FiscalDeliverySubject).default(FiscalDeliverySubject.DOCUMENT)
  })
  .strict()
  // The answer of the authority is handed over for an invalidation only: a document has its own files
  .refine(
    body => body.means !== FiscalHandMeans.ANSWER || body.subject === FiscalDeliverySubject.VOID,
    {
      path: ['means']
    }
  )
export type HandOverFiscalDeliveryBody = z.output<typeof handOverFiscalDeliverySchema>
// What a caller sends: the subject is the document's when it is left out
export type HandOverFiscalDeliveryInput = z.input<typeof handOverFiscalDeliverySchema>
// Which delivery of a document is read
export const fiscalDeliveryQuerySchema = z
  .object({ subject: z.enum(FiscalDeliverySubject).default(FiscalDeliverySubject.DOCUMENT) })
  .strict()
export type FiscalDeliveryQuery = z.output<typeof fiscalDeliveryQuerySchema>

// A person starts a contingency of the issuer (Step 4B.7c-7): one of the reasons the provider's manifest declares, and what they say of it
export const enterFiscalContingencySchema = z
  .object({
    reason: text(FiscalFieldLimits.CODE),
    motive: text(FiscalContingencyLimits.MOTIVE_MAX_LENGTH).nullable().optional()
  })
  .strict()
export type EnterFiscalContingencyBody = z.output<typeof enterFiscalContingencySchema>

// A person ends it: who answers for the establishment, when the provider's authority asks
export const endFiscalContingencySchema = z
  .object({
    responsible: voidPartySchema.optional(),
    // The real instant the situation ended, when the person knows it (checked against the start and the clock by the service)
    endedAt: isoDateTimeSchema({ offset: true }).optional()
  })
  .strict()
export type EndFiscalContingencyBody = z.output<typeof endFiscalContingencySchema>

// What the person checked with the authority of the first issuer: that the document is not there
export const confirmFiscalIssuerChangeSchema = fiscalReasonBodySchema
export type ConfirmFiscalIssuerChangeBody = z.output<typeof confirmFiscalIssuerChangeSchema>
