/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'

import { rememberReturnPath, takeReturnPath } from './session-return'
import { useSignOut } from './use-sign-out'

const replace = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))
jest.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ clear: jest.fn() }) }))
jest.mock('./api', () => ({
  apiClient: {},
  browserSession: { logout: jest.fn().mockResolvedValue(undefined) }
}))
jest.mock('./push/push-browser', () => ({ unsubscribeFromPush: jest.fn().mockResolvedValue(null) }))
jest.mock('./toast', () => ({ toast: { error: jest.fn() } }))
jest.mock('./use-error-text', () => ({ useErrorText: () => (): string => 'error' }))

describe('useSignOut', () => {
  beforeEach(() => {
    window.localStorage.clear()
    replace.mockClear()
  })

  it('does not leave the screen of this session for whoever signs in next', async () => {
    rememberReturnPath('/s/a/orders', 'user-a')
    const { result } = renderHook(() => useSignOut())
    await act(async () => {
      await result.current.signOut()
    })
    expect(replace).toHaveBeenCalled()
    expect(takeReturnPath('user-a')).toBeNull()
  })
})
