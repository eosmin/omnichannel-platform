'use client'

import { useFormatter } from 'next-intl'
import { useCallback } from 'react'

import { monthOf } from './purchase-rectification'

// The months an api refusal names (`YYYY-MM`), as a sentence list in the language of the screen ("January 2027 and February 2027")
export function useMonthsText(): (months: readonly string[]) => string {
  const format = useFormatter()
  return useCallback(
    (months: readonly string[]): string =>
      format.list(
        months.map(month => {
          const { year, month: number } = monthOf(month)
          return format.dateTime(new Date(Date.UTC(year, number - 1, 1)), {
            year: 'numeric',
            month: 'long',
            timeZone: 'UTC'
          })
        }),
        { type: 'conjunction' }
      ),
    [format]
  )
}
