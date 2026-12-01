import { z } from 'zod'

import { ApiRoutes } from '@platform/core/api'
import {
  type createExcludedSubjectPurchaseSchema,
  PaginationLimits,
  type voidExcludedSubjectPurchaseSchema
} from '@platform/core/domain'

import type { ApiClient } from './api-client'

// Purchases from an excluded subject (D20b): what the buyer paid to a seller who is not a taxpayer of the VAT. The seller comes back as a MASK
// (the api never returns the name or the document of a natural person whole to a list); the income tax withheld is the api's computation and
// the body has no field for it. Money is whole USD cents, a date is a day ('YYYY-MM-DD'). The body is typed by the very schema the api
// validates with, so a form that compiles sends what the api takes.

const lineSchema = z.object({
  lineNo: z.number().int(),
  description: z.string(),
  kind: z.string(),
  amountCents: z.number().int()
})

const purchaseSchema = z.object({
  id: z.string(),
  purchasedOn: z.string(),
  seller: z.object({
    documentType: z.string(),
    nameMasked: z.string().nullable(),
    documentMasked: z.string().nullable()
  }),
  documentSeries: z.string().nullable(),
  generationCode: z.string().nullable(),
  amountCents: z.number().int(),
  vatWithheldCents: z.number().int(),
  incomeTaxWithheldCents: z.number().int(),
  operationType: z.string(),
  expenseClass: z.string(),
  sector: z.string(),
  costType: z.string(),
  createdAt: z.string(),
  // Set once the record was voided (final): the reason of the closed list and when
  void: z.object({ reason: z.string(), voidedAt: z.string() }).nullable(),
  lines: z.array(lineSchema),
  // Only in the answer of the capture: what the saved record says about itself, as codes (an api that does not say it reads as none)
  warnings: z.array(z.string()).default([])
})
export type ExcludedSubjectPurchaseView = z.output<typeof purchaseSchema>

const pageSchema = z.object({
  data: z.array(purchaseSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean()
})
export type ExcludedSubjectPurchasePageView = z.output<typeof pageSchema>

export type CreateExcludedSubjectPurchaseInput = z.input<typeof createExcludedSubjectPurchaseSchema>

export function fetchExcludedSubjectPurchasePage(
  client: ApiClient,
  storeId: string,
  cursor: string | null,
  signal?: AbortSignal
): Promise<ExcludedSubjectPurchasePageView> {
  const search = new URLSearchParams({ limit: String(PaginationLimits.DEFAULT) })
  if (cursor !== null) search.set('cursor', cursor)
  return client.request(`${ApiRoutes.excludedSubjectPurchases.list}?${search.toString()}`, {
    schema: pageSchema,
    storeId,
    signal
  })
}

export function createExcludedSubjectPurchase(
  client: ApiClient,
  storeId: string,
  input: CreateExcludedSubjectPurchaseInput
): Promise<ExcludedSubjectPurchaseView> {
  return client.request(ApiRoutes.excludedSubjectPurchases.create, {
    method: 'POST',
    body: input,
    schema: purchaseSchema,
    storeId
  })
}

export type VoidExcludedSubjectPurchaseInput = z.input<typeof voidExcludedSubjectPurchaseSchema>

// Irreversible: the record is voided for good (a record that an exported annex held also needs `rectification`); the interface asks before it
export function voidExcludedSubjectPurchase(
  client: ApiClient,
  storeId: string,
  id: string,
  input: VoidExcludedSubjectPurchaseInput
): Promise<ExcludedSubjectPurchaseView> {
  return client.request(ApiRoutes.excludedSubjectPurchases.void(encodeURIComponent(id)), {
    method: 'POST',
    body: input,
    schema: purchaseSchema,
    storeId
  })
}
