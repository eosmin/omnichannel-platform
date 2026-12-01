/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'

import { LoginForm } from './login-form'

jest.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key
}))
jest.mock('../../lib/api', () => ({ apiClient: {} }))
jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<Record<string, unknown>>('@platform/api-client'),
  requestMagicLink: jest.fn()
}))
jest.mock('../../lib/use-error-text', () => ({ useCodeText: () => (code: string) => code }))

describe('LoginForm', () => {
  afterEach(() => window.history.pushState(null, '', '/'))

  it('says that the session expired when the address names that reason', () => {
    window.history.pushState(null, '', '/login?reason=expired')
    render(<LoginForm />)
    expect(screen.getByText('login.expired')).toBeTruthy()
  })

  it('says nothing about an expiry on a plain visit or an unknown reason', () => {
    window.history.pushState(null, '', '/login?reason=whatever')
    render(<LoginForm />)
    expect(screen.queryByText('login.expired')).toBeNull()
  })
})
