import { z } from 'zod'

import { ApiRoutes } from '@platform/core/api'
import {
  type CreateDsrSellerRequestBody,
  type DsrSellerApproveBody,
  type DsrSellerDecisionBody,
  type DsrSellerRejectBody,
  PaginationLimits,
  type SettleUnreadableSellerBody
} from '@platform/core/domain'

import type { ApiClient } from './api-client'

// The data requests of the sellers of the purchases from an excluded subject (Step 7.2, DSR-seller). They belong to the organization and are read
// through one of the person's stores. The seller is never in an answer: the request names the purchases by id and keeps a fingerprint of the
// document, so nothing here can show a name or a number (and the document the person typed travels in the body of ONE call, never in an address).
// A status or a code a newer server adds stays as the text it came as and is drawn generically.

const approvalSchema = z.object({ userId: z.string(), at: z.string() })

// What the closed request kept (the retained records): counts and the end of the retention. The legal basis is an inference of the project and
// the answer says so (`inference`)
const retainedSchema = z.object({
  legalBasis: z.string(),
  inference: z.boolean(),
  purchases: z.number().int(),
  documents: z.number().int(),
  retentionEndsOn: z.string()
})
export type DsrSellerRetainedView = z.output<typeof retainedSchema>

const requestSchema = z.object({
  id: z.string(),
  status: z.string(),
  requestedAt: z.string(),
  deadlineAt: z.string(),
  requestedBy: z.string().nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  approvals: z.array(approvalSchema),
  purchaseIds: z.array(z.string()),
  indexGaps: z.number().int(),
  rejectionReason: z.string().nullable(),
  retainedRecordsSummary: retainedSchema.nullable().catch(null),
  notes: z.string().nullable(),
  // The day the file of the request stands until; null while it is not made yet. A server that does not send it reads as "not made yet".
  fileExpiresAt: z.string().nullable().catch(null)
})
export type DsrSellerRequestView = z.output<typeof requestSchema>

const pageSchema = z.object({
  data: z.array(requestSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean()
})
export type DsrSellerRequestPageView = z.output<typeof pageSchema>

export function fetchDsrSellerRequestPage(
  client: ApiClient,
  storeId: string,
  cursor: string | null,
  signal?: AbortSignal
): Promise<DsrSellerRequestPageView> {
  const search = new URLSearchParams({ limit: String(PaginationLimits.DEFAULT) })
  if (cursor !== null) search.set('cursor', cursor)
  return client.request(`${ApiRoutes.compliance.dsrSeller}?${search.toString()}`, {
    schema: pageSchema,
    storeId,
    signal
  })
}

export function fetchDsrSellerRequest(
  client: ApiClient,
  storeId: string,
  id: string,
  signal?: AbortSignal
): Promise<DsrSellerRequestView> {
  return client.request(ApiRoutes.compliance.dsrSellerById(encodeURIComponent(id)), {
    schema: requestSchema,
    storeId,
    signal
  })
}

// The body holds the type and number of a natural person's document and the proof of identity: the caller keeps it in its state only
export function createDsrSellerRequest(
  client: ApiClient,
  storeId: string,
  body: CreateDsrSellerRequestBody
): Promise<DsrSellerRequestView> {
  return client.request(ApiRoutes.compliance.dsrSeller, {
    method: 'POST',
    body,
    schema: requestSchema,
    storeId
  })
}

export function approveDsrSellerRequest(
  client: ApiClient,
  storeId: string,
  id: string,
  body: DsrSellerApproveBody
): Promise<DsrSellerRequestView> {
  return client.request(ApiRoutes.compliance.dsrSellerApprove(encodeURIComponent(id)), {
    method: 'POST',
    body,
    schema: requestSchema,
    storeId
  })
}

export function rejectDsrSellerRequest(
  client: ApiClient,
  storeId: string,
  id: string,
  body: DsrSellerRejectBody
): Promise<DsrSellerRequestView> {
  return client.request(ApiRoutes.compliance.dsrSellerReject(encodeURIComponent(id)), {
    method: 'POST',
    body,
    schema: requestSchema,
    storeId
  })
}

export function closeDsrSellerRequest(
  client: ApiClient,
  storeId: string,
  id: string,
  body: DsrSellerDecisionBody
): Promise<DsrSellerRequestView> {
  return client.request(ApiRoutes.compliance.dsrSellerClose(encodeURIComponent(id)), {
    method: 'POST',
    body,
    schema: requestSchema,
    storeId
  })
}

// The sellers the nightly index cannot read (DSR-seller PR 2a), by id: never by what they hold. `needsDecision` is false for a decision taken
// under a key that is no longer the current one. A code the server adds later stays as the text it came as.
const indexMarkSchema = z.object({
  id: z.string(),
  purchaseId: z.string(),
  failureCode: z.string(),
  flaggedAt: z.string(),
  settledAt: z.string().nullable(),
  settledBy: z.string().nullable(),
  settleReason: z.string().nullable(),
  needsDecision: z.boolean()
})
export type DsrSellerIndexMarkView = z.output<typeof indexMarkSchema>

const indexStatusSchema = z.object({
  pending: z.number().int(),
  data: z.array(indexMarkSchema),
  hasMore: z.boolean()
})
export type DsrSellerIndexStatusView = z.output<typeof indexStatusSchema>

export function fetchDsrSellerIndexStatus(
  client: ApiClient,
  storeId: string,
  signal?: AbortSignal
): Promise<DsrSellerIndexStatusView> {
  return client.request(ApiRoutes.compliance.dsrSellerIndex, {
    schema: indexStatusSchema,
    storeId,
    signal
  })
}

export function settleDsrSellerIndexMark(
  client: ApiClient,
  storeId: string,
  purchaseId: string,
  body: SettleUnreadableSellerBody
): Promise<DsrSellerIndexMarkView> {
  return client.request(ApiRoutes.compliance.dsrSellerIndexSettle(encodeURIComponent(purchaseId)), {
    method: 'POST',
    body,
    schema: indexMarkSchema,
    storeId
  })
}

// The signed link to the encrypted file of a request AND its password, in one answer. The link is a few minutes long; the password is a
// secret that this answer alone carries (a link of another scheme, like javascript:, is refused): the caller keeps it in its state only, shows it once and drops it (never storage, cache or address)
const exportDownloadSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
  filename: z.string(),
  expiresInSeconds: z.number().int().positive(),
  fileExpiresAt: z.iso.datetime(),
  password: z.string().min(1)
})
export type DsrSellerExportDownloadView = z.output<typeof exportDownloadSchema>

export function downloadDsrSellerExport(
  client: ApiClient,
  storeId: string,
  id: string,
  signal?: AbortSignal
): Promise<DsrSellerExportDownloadView> {
  return client.request(ApiRoutes.compliance.dsrSellerExportDownload(encodeURIComponent(id)), {
    method: 'POST',
    schema: exportDownloadSchema,
    storeId,
    signal
  })
}
