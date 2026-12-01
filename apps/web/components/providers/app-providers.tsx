'use client'

import { QueryClientProvider } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { type ReactElement, type ReactNode, useEffect, useState } from 'react'

import { browserSession } from '../../lib/api'
import { createQueryClient } from '../../lib/query-client'
import { cachedUserId, expiredLoginPath } from '../../lib/session-return'

import { TimeZoneProvider } from './time-zone-provider'

export function AppProviders({ children }: { children: ReactNode }): ReactElement {
  const router = useRouter()
  const [queryClient] = useState(createQueryClient)

  // The refresh found the session gone: nothing cached belongs to this person any more
  useEffect(
    () =>
      browserSession.onSessionLost(() => {
        // Who it was, before the cache goes: the path is only given back to the same person
        const userId = cachedUserId(queryClient)
        queryClient.clear()
        router.replace(expiredLoginPath(userId))
      }),
    [queryClient, router]
  )

  return (
    <QueryClientProvider client={queryClient}>
      <TimeZoneProvider>{children}</TimeZoneProvider>
    </QueryClientProvider>
  )
}
