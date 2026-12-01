'use client'

import {
  type InfiniteData,
  useInfiniteQuery,
  type UseInfiniteQueryResult,
  useMutation,
  type UseMutationResult,
  useQuery,
  type UseQueryResult,
  useQueryClient
} from '@tanstack/react-query'

import {
  approveDsrSellerRequest,
  closeDsrSellerRequest,
  createDsrSellerRequest,
  downloadDsrSellerExport,
  type DsrSellerExportDownloadView,
  type DsrSellerIndexMarkView,
  type DsrSellerIndexStatusView,
  type DsrSellerRequestPageView,
  type DsrSellerRequestView,
  fetchDsrSellerIndexStatus,
  fetchDsrSellerRequestPage,
  QueryKeys,
  rejectDsrSellerRequest,
  settleDsrSellerIndexMark
} from '@platform/api-client'
import type {
  CreateDsrSellerRequestBody,
  DsrSellerApproveBody,
  DsrSellerDecisionBody,
  DsrSellerRejectBody,
  SettleUnreadableSellerBody
} from '@platform/core/domain'

import { apiClient } from '../api'

export const DsrSellerDecisions = { APPROVE: 'approve', REJECT: 'reject', CLOSE: 'close' } as const
export type DsrSellerDecisionKind = (typeof DsrSellerDecisions)[keyof typeof DsrSellerDecisions]

// The requests of the sellers, newest first, read by cursor
export function useDsrSellerRequestPages(
  storeId: string,
  enabled: boolean
): UseInfiniteQueryResult<InfiniteData<DsrSellerRequestPageView, string | null>> {
  return useInfiniteQuery({
    queryKey: QueryKeys.purchases.dsrSeller(storeId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchDsrSellerRequestPage(apiClient, storeId, pageParam, signal),
    getNextPageParam: last => (last.hasMore ? last.nextCursor : undefined),
    enabled
  })
}

// The body holds the type and number of a natural person's document and the proof of identity: the cache forgets the mutation (and its variables)
// the moment it ends, and it never retries by itself (a refusal of the lookup rate or of the index does not change by asking again)
export function useCreateDsrSellerRequest(
  storeId: string
): UseMutationResult<DsrSellerRequestView, Error, CreateDsrSellerRequestBody> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateDsrSellerRequestBody) =>
      createDsrSellerRequest(apiClient, storeId, body),
    gcTime: 0,
    retry: false,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: QueryKeys.purchases.dsrSeller(storeId) })
  })
}

// A decision: whatever the answer (even a refusal because somebody decided first) the list is read again, so the screen never keeps a state the
// api left behind. Its variables hold only the id and a code of the closed list.
export function useDsrSellerDecision(
  storeId: string
): UseMutationResult<
  DsrSellerRequestView,
  Error,
  | { kind: 'approve'; id: string; body: DsrSellerApproveBody }
  | { kind: 'reject'; id: string; body: DsrSellerRejectBody }
  | { kind: 'close'; id: string; body: DsrSellerDecisionBody }
> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: variables => {
      if (variables.kind === DsrSellerDecisions.APPROVE) {
        return approveDsrSellerRequest(apiClient, storeId, variables.id, variables.body)
      }
      return variables.kind === DsrSellerDecisions.REJECT
        ? rejectDsrSellerRequest(apiClient, storeId, variables.id, variables.body)
        : closeDsrSellerRequest(apiClient, storeId, variables.id, variables.body)
    },
    gcTime: 0,
    retry: false,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: QueryKeys.purchases.dsrSeller(storeId) })
  })
}

// How complete the index of the sellers is and the unreadable ones. It is read only by who manages the fiscal documents and reviews requests.
export function useDsrSellerIndexStatus(
  storeId: string,
  enabled: boolean
): UseQueryResult<DsrSellerIndexStatusView> {
  return useQuery({
    queryKey: QueryKeys.purchases.dsrSellerIndex(storeId),
    queryFn: ({ signal }) => fetchDsrSellerIndexStatus(apiClient, storeId, signal),
    enabled
  })
}

// Leaves one unreadable seller out of the count. Whatever the answer (a 409 because somebody decided first) the status is read again; the
// variables hold an id and a code of the closed list.
export function useSettleDsrSellerIndexMark(
  storeId: string
): UseMutationResult<
  DsrSellerIndexMarkView,
  Error,
  { purchaseId: string; body: SettleUnreadableSellerBody }
> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: variables =>
      settleDsrSellerIndexMark(apiClient, storeId, variables.purchaseId, variables.body),
    gcTime: 0,
    // Defence in depth: the client of the app already tries no mutation again
    retry: false,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: QueryKeys.purchases.dsrSellerIndex(storeId) })
  })
}

// The link to the file AND its password come in one answer. The mutation keeps the answer in `data` for as long as it lives, so it does not
// live: `gcTime: 0` drops it when it ends, it never retries (each ask is audited and signs a new link), and the caller moves what it shows
// to its own state and calls `reset`. Nothing here reads or writes the cache of the queries.
export function useDsrSellerExportDownload(
  storeId: string
): UseMutationResult<DsrSellerExportDownloadView, Error, string> {
  return useMutation({
    mutationFn: (requestId: string) => downloadDsrSellerExport(apiClient, storeId, requestId),
    gcTime: 0,
    retry: false
  })
}
