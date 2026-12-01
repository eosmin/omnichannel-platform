/**
 * @jest-environment jsdom
 */
import { useQueryClient } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { type ReactElement, useEffect } from 'react'

import { AppPaths, QueryKeys } from '@platform/api-client'

import { takeReturnPath } from '../../lib/session-return'

import { AppProviders } from './app-providers'

const replace = jest.fn()
let lost: (() => void) | null = null

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))
jest.mock('../../lib/api', () => ({
  browserSession: {
    onSessionLost: (listener: () => void) => {
      lost = listener
      return () => {
        lost = null
      }
    }
  }
}))
jest.mock('./time-zone-provider', () => ({
  TimeZoneProvider: ({ children }: { children: ReactElement }) => children
}))

function SeedProfile(): null {
  const queryClient = useQueryClient()
  useEffect(() => {
    queryClient.setQueryData(QueryKeys.session, { id: 'user-a' })
  }, [queryClient])
  return null
}

describe('AppProviders, when the session is lost', () => {
  beforeEach(() => {
    window.localStorage.clear()
    replace.mockClear()
    window.history.pushState(null, '', '/s/a/orders')
  })

  it('remembers the screen with who was signed in, clears the cache and goes to the login', () => {
    render(
      <AppProviders>
        <SeedProfile />
      </AppProviders>
    )
    lost?.()
    expect(replace).toHaveBeenCalledWith(AppPaths.loginExpired)
    // Only the same person gets the path back: the id was read before the cache was cleared
    expect(takeReturnPath('user-b')).toBeNull()
  })

  it('gives the path back to the person who was signed in', () => {
    render(
      <AppProviders>
        <SeedProfile />
      </AppProviders>
    )
    lost?.()
    expect(takeReturnPath('user-a')).toBe('/s/a/orders')
  })
})
