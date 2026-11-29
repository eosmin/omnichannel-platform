'use client'

import {
  type InfiniteData,
  useInfiniteQuery,
  type UseInfiniteQueryResult,
  useMutation,
  type UseMutationResult,
  useQueryClient
} from '@tanstack/react-query'

import {
  approveDsrSellerRequest,
  closeDsrSellerRequest,
  createDsrSellerRequest,
  type DsrSellerRequestPageView,
  type DsrSellerRequestView,
  fetchDsrSellerRequestPage,
  QueryKeys,
  rejectDsrSellerRequest
} from '@platform/api-client'
import type {
  CreateDsrSellerRequestBody,
  DsrSellerApproveBody,
  DsrSellerDecisionBody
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
  | { kind: 'reject' | 'close'; id: string; body: DsrSellerDecisionBody }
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
