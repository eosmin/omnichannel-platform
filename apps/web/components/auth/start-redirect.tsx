'use client'

import { useQueryClient } from '@tanstack/react-query'
import { TriangleAlert } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactElement, useEffect } from 'react'

import { ApiError } from '@platform/api-client'
import { HttpStatusCodes } from '@platform/core/errors'

import { readLastStoreId } from '../../lib/last-store'
import { cachedUserId, expiredLoginPath } from '../../lib/session-return'
import { chooseStartPath } from '../../lib/start-path'
import { useProfile } from '../../lib/use-profile'
import { StatusScreen } from '../shared/status-screen'
import { LoadingScreen } from '../shell/session-gate'
import { Button } from '../ui/button'

// "/" has no content: it reads the profile (which also trades the cookie for an access token) and
// goes to the store the person used last
export function StartRedirect(): ReactElement {
  const t = useTranslations()
  const router = useRouter()
  const queryClient = useQueryClient()
  const profile = useProfile()

  const target =
    profile.data === undefined
      ? null
      : chooseStartPath(
          profile.data.memberships,
          readLastStoreId(),
          typeof window === 'undefined' ? '' : window.location.search
        )
  const unauthorized =
    profile.error instanceof ApiError && profile.error.status === HttpStatusCodes.UNAUTHORIZED

  useEffect(() => {
    if (target !== null) router.replace(target)
    else if (unauthorized) router.replace(expiredLoginPath(cachedUserId(queryClient)))
  }, [target, unauthorized, router, queryClient])

  if (profile.isError && !unauthorized) {
    return (
      <StatusScreen icon={TriangleAlert} title={t('errorPage.title')} body={t('errorPage.body')}>
        <Button onClick={() => void profile.refetch()}>{t('common.tryAgain')}</Button>
      </StatusScreen>
    )
  }
  return <LoadingScreen />
}
