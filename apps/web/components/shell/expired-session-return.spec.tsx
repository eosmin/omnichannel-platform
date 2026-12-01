/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'

import { ApiError, AppPaths, QueryKeys } from '@platform/api-client'
import { HttpStatusCodes } from '@platform/core/errors'

import { cachedUserId, takeReturnPath } from '../../lib/session-return'
import { StartRedirect } from '../auth/start-redirect'

import { NoAccessScreen } from './no-access-screen'
import { SessionGate } from './session-gate'

const replace = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace, push: jest.fn() }) }))
jest.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ list: (items: string[]) => items.join(',') })
}))
jest.mock('../../lib/use-profile', () => ({
  useProfile: () => ({
    data: undefined,
    isPending: false,
    isError: true,
    error: new ApiError(HttpStatusCodes.UNAUTHORIZED, 'AUTH_UNAUTHORIZED', 'no session'),
    refetch: jest.fn()
  })
}))
jest.mock('../auth/sign-out-button', () => ({ SignOutButton: () => null }))

const SITES: [string, () => ReactElement][] = [
  ['SessionGate', () => <SessionGate>{() => null}</SessionGate>],
  ['StartRedirect', () => <StartRedirect />],
  ['NoAccessScreen', () => <NoAccessScreen />]
]

function renderWithCache(element: ReactElement, cachedId: string | null): void {
  const queryClient = new QueryClient()
  if (cachedId !== null) queryClient.setQueryData(QueryKeys.session, { id: cachedId })
  render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>)
}

describe.each(SITES)('%s, with a session that ended', (_name, element) => {
  beforeEach(() => {
    window.localStorage.clear()
    replace.mockClear()
    window.history.pushState(null, '', '/s/a/orders')
  })

  it('goes to the login remembering who it was', () => {
    renderWithCache(element(), 'user-a')
    expect(replace).toHaveBeenCalledWith(AppPaths.loginExpired)
    expect(takeReturnPath('user-b')).toBeNull()
  })

  it('gives the path back to the same person', () => {
    renderWithCache(element(), 'user-a')
    expect(takeReturnPath('user-a')).toBe('/s/a/orders')
  })
})

describe('cachedUserId', () => {
  it('reads the person of the cached profile, and nobody when there is none', () => {
    const queryClient = new QueryClient()
    expect(cachedUserId(queryClient)).toBeNull()
    queryClient.setQueryData(QueryKeys.session, { id: 'user-a' })
    expect(cachedUserId(queryClient)).toBe('user-a')
  })
})
