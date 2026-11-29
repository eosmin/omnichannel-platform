// The shape of every list endpoint (TDD_08 §2.4). The cursor is opaque: where the next page starts (an endpoint may encode the last row's sort key and id, so that a row deleted meanwhile does not break the next page).
export interface CursorPage<T> {
  data: T[]
  nextCursor: string | null
  hasMore: boolean
}

// A list that has always been a bare array (a public contract of the plugin api) cannot take the envelope without breaking whoever reads it:
// it stays an array, is capped, and says in this header where the rest starts (absent when there is no more)
export const PaginationHeaders = { NEXT_CURSOR: 'x-next-cursor' } as const

export const PaginationLimits = {
  DEFAULT: 25,
  MAX: 100
} as const
