/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import {
  ApiError,
  AppPaths,
  fetchAccountProfile,
  fetchInvitationPreview
} from '@platform/api-client'
import { HttpStatusCodes } from '@platform/core/errors'

import { browserSession } from '../../lib/api'
import { rememberReturnPath, takeReturnPath } from '../../lib/session-return'

import { InvitationCard } from './invitation-card'

const replace = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))
jest.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => (): string => 'error' }))
jest.mock('../../lib/role-label', () => ({ useRoleLabel: () => (role: string) => role }))
jest.mock('../../components/auth/sign-out-button', () => ({ SignOutButton: () => null }))
jest.mock('../../lib/api', () => ({
  apiClient: {},
  browserSession: { acceptInvitation: jest.fn() }
}))
jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<Record<string, unknown>>('@platform/api-client'),
  fetchInvitationPreview: jest.fn(),
  fetchAccountProfile: jest.fn()
}))

describe('InvitationCard, when the invitation is accepted', () => {
  beforeEach(() => {
    window.localStorage.clear()
    replace.mockClear()
  })

  it('forgets the screen a session left behind, which is not this new person’s', async () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    jest.mocked(fetchInvitationPreview).mockResolvedValue({
      email: 'b@example.com',
      storeName: 'Store',
      roleName: 'agent',
      inviterName: 'Owner',
      expiresAt: '2026-12-31T00:00:00Z'
    })
    jest
      .mocked(fetchAccountProfile)
      .mockRejectedValue(new ApiError(HttpStatusCodes.UNAUTHORIZED, 'AUTH_UNAUTHORIZED', 'no'))
    jest
      .mocked(browserSession.acceptInvitation)
      .mockResolvedValue({ store: { id: 's1', name: 'Store' }, role: 'agent' })
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <InvitationCard token="secret-token" />
      </QueryClientProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'invitation.accept' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith(AppPaths.store.inbox('s1')))
    expect(takeReturnPath('user-a')).toBeNull()
  })
})
