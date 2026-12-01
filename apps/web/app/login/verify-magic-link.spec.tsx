/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, waitFor } from '@testing-library/react'

import { fetchAccountProfile } from '@platform/api-client'

import { rememberReturnPath } from '../../lib/session-return'

import { VerifyMagicLink } from './verify-magic-link'

const replace = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))
jest.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
jest.mock('../../lib/use-error-text', () => ({ useCodeText: () => (code: string) => code }))
jest.mock('../../lib/api', () => ({
  apiClient: {},
  browserSession: { consume: jest.fn().mockResolvedValue({}) }
}))
jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<Record<string, unknown>>('@platform/api-client'),
  fetchAccountProfile: jest.fn()
}))

function open(): void {
  window.history.pushState(null, '', '/login/verify#token=abc')
  render(
    <QueryClientProvider client={new QueryClient()}>
      <VerifyMagicLink />
    </QueryClientProvider>
  )
}

describe('VerifyMagicLink, after the link is traded for a session', () => {
  beforeEach(() => {
    window.localStorage.clear()
    replace.mockClear()
    jest.mocked(fetchAccountProfile).mockReset()
  })

  it('goes to the screen where the same person was', async () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    jest.mocked(fetchAccountProfile).mockResolvedValue({ id: 'user-a' } as never)
    open()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/s/a/orders'))
  })

  it('goes to the start when another person signs in', async () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    jest.mocked(fetchAccountProfile).mockResolvedValue({ id: 'user-b' } as never)
    open()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
  })

  it('goes to the start when the profile cannot be read, and forgets the path', async () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    jest.mocked(fetchAccountProfile).mockRejectedValue(new Error('down'))
    open()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    expect(window.localStorage.getItem('platform_return_to')).toBeNull()
  })

  it('goes to the start with nothing remembered, without asking for the profile', async () => {
    open()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    expect(fetchAccountProfile).not.toHaveBeenCalled()
  })
})
