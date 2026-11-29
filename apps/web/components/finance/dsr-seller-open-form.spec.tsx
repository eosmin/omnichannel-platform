/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import { DsrSellerLimits } from '@platform/core/domain'

import { DsrSellerOpenForm } from './dsr-seller-open-form'

const mockCreate = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  createDsrSellerRequest: (...args: unknown[]): unknown => mockCreate(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const NUMBER = '012345678-9'
const PROOF = 'DUI shown at the counter and compared'

function renderForm(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DsrSellerOpenForm storeId="s1" />
    </QueryClientProvider>
  )
}
const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}
const fill = (): void => {
  type('documentType.label', '13')
  type('documentNumber.label', NUMBER)
  type('identityProof.label', PROOF)
}
const open = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'submit' }))
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the form that opens a request of a seller', () => {
  it('keeps the sensitive fields away from the browser: no autocomplete, no correction', () => {
    renderForm()
    for (const label of ['documentType.label', 'documentNumber.label', 'identityProof.label']) {
      const field = screen.getByLabelText(label)
      expect(field.getAttribute('autocomplete')).toBe('off')
      expect(field.getAttribute('autocorrect')).toBe('off')
      expect(field.getAttribute('spellcheck')).toBe('false')
    }
  })

  it('does not send an incomplete form, and puts the focus on the first field with a problem', () => {
    renderForm()
    type('identityProof.label', 'short')
    open()
    expect(mockCreate).not.toHaveBeenCalled()
    const first = screen.getByLabelText('documentType.label')
    expect(first.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(first)
    expect(screen.getByLabelText('identityProof.label').getAttribute('aria-invalid')).toBe('true')
  })

  it('sends exactly the three fields, trimmed, and nothing else', async () => {
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    type('documentType.label', ' 13 ')
    type('documentNumber.label', ` ${NUMBER} `)
    type('identityProof.label', ` ${PROOF} `)
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    expect(mockCreate.mock.calls[0]?.[2]).toStrictEqual({
      documentType: '13',
      documentNumber: NUMBER,
      identityProof: PROOF
    })
  })

  it('wipes what was typed when the request is made, and never shows it back', async () => {
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalled())
    await waitFor(() => {
      for (const label of ['documentType.label', 'documentNumber.label', 'identityProof.label']) {
        expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe('')
      }
    })
    expect(document.body.textContent).not.toContain(NUMBER)
    expect(document.body.textContent).not.toContain(PROOF)
  })

  it('wipes what was typed after a refusal too, and says what the api refused', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(409, 'SELLER_INDEX_INCOMPLETE', 'x', null, {}))
    renderForm()
    fill()
    open()
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe('')
    expect(document.body.textContent).not.toContain(NUMBER)
  })

  it('names the rate limit in its own words', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'x', null, {}))
    renderForm()
    fill()
    open()
    expect((await screen.findByRole('alert')).textContent).toBe('tooMany')
  })

  it('never writes the document or the proof to storage or to the address', async () => {
    const local = jest.spyOn(Storage.prototype, 'setItem')
    const replace = jest.spyOn(window.history, 'replaceState')
    const push = jest.spyOn(window.history, 'pushState')
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalled())
    expect(local).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(window.location.href).not.toContain(NUMBER)
    expect(window.location.search).toBe('')
  })

  it('counts the characters of the proof for the person, within the limits of the core', () => {
    renderForm()
    type('identityProof.label', PROOF)
    expect(
      screen.getByText(
        `identityProof.count:${JSON.stringify({ count: PROOF.length, max: DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH })}`
      )
    ).toBeTruthy()
  })
})
