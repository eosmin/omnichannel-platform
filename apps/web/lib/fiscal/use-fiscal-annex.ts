'use client'

import { useMutation, type UseMutationResult } from '@tanstack/react-query'

import { fetchFiscalAnnex } from '@platform/api-client'

import { apiClient } from '../api'

import { AnnexSaveError } from './annex-error'
import { annexFileName } from './annex-form'
import { type AnnexNotice, parseAnnexNotices } from './annex-notices'
import { saveAnnexFile } from './save-annex-file'

export interface AnnexRequest {
  annexId: string
  year: number
  month: number
}

// Takes the file of one annex out and saves it at once. The file holds the personal data of customers and suppliers, so the bytes are never
// returned to the page (they would sit in the state of React and of the cache): the answer is the name of the file and what it left out,
// counts only. It is a mutation with no key and no cache time, nothing is read again by itself, and nothing is logged.
export function useFiscalAnnex(
  storeId: string
): UseMutationResult<{ fileName: string; notices: AnnexNotice[] }, Error, AnnexRequest> {
  return useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async input => {
      const file = await fetchFiscalAnnex(apiClient, storeId, input)
      const fileName = annexFileName(input.annexId, input.year, input.month)
      try {
        saveAnnexFile(fileName, file.bytes)
      } catch {
        throw new AnnexSaveError()
      }
      return { fileName, notices: parseAnnexNotices(file.notices) }
    }
  })
}
