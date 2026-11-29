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
  type CreateExcludedSubjectPurchaseInput,
  createExcludedSubjectPurchase,
  type ExcludedSubjectPurchasePageView,
  type ExcludedSubjectPurchaseView,
  fetchExcludedSubjectPurchasePage,
  QueryKeys,
  voidExcludedSubjectPurchase,
  type VoidExcludedSubjectPurchaseInput
} from '@platform/api-client'

import { apiClient } from '../api'

// The hooks of the purchases from an excluded subject (D20b). The list is newest first and read by cursor.
export function useExcludedSubjectPurchasePages(
  storeId: string,
  enabled: boolean
): UseInfiniteQueryResult<InfiniteData<ExcludedSubjectPurchasePageView, string | null>> {
  return useInfiniteQuery({
    queryKey: QueryKeys.purchases.excludedSubject(storeId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchExcludedSubjectPurchasePage(apiClient, storeId, pageParam, signal),
    getNextPageParam: last => (last.hasMore ? last.nextCursor : undefined),
    enabled
  })
}

export function useCreateExcludedSubjectPurchase(
  storeId: string
): UseMutationResult<ExcludedSubjectPurchaseView, Error, CreateExcludedSubjectPurchaseInput> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateExcludedSubjectPurchaseInput) =>
      createExcludedSubjectPurchase(apiClient, storeId, input),
    // The body holds the name and the document of a natural person: the cache forgets the mutation (and its variables) the moment it ends
    gcTime: 0,
    // Returned, so the mutation settles after the list has been read again
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: QueryKeys.purchases.excludedSubject(storeId) })
  })
}

// Voiding a record is final. The mutation is forgotten the moment it ends (its variables hold only closed-list reasons, but nothing of a
// record outlives the screen), and it never retries by itself: a refusal of permission or of state does not change by asking again
export function useVoidExcludedSubjectPurchase(
  storeId: string
): UseMutationResult<
  ExcludedSubjectPurchaseView,
  Error,
  { id: string; input: VoidExcludedSubjectPurchaseInput }
> {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: VoidExcludedSubjectPurchaseInput }) =>
      voidExcludedSubjectPurchase(apiClient, storeId, id, input),
    gcTime: 0,
    retry: false,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: QueryKeys.purchases.excludedSubject(storeId) })
  })
}
