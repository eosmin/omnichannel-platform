/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'

import { ApiError } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'

import { FiscalAnnexesPage } from './fiscal-annexes-page'

const mockFetchAnnex = jest.fn()
const mockSave = jest.fn<void, unknown[]>()
let permissions: string[] = []

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchFiscalAnnex: (...args: unknown[]): unknown => mockFetchAnnex(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/fiscal/save-annex-file', () => ({
  saveAnnexFile: (...args: unknown[]): void => {
    mockSave(...args)
  }
}))
jest.mock('../../components/providers/store-context', () => ({
  useStore: () => ({ storeId: 's1', can: (permission: string) => permissions.includes(permission) })
}))
jest.mock('../../lib/fiscal/use-fiscal', () => ({
  useFiscalProviders: () => ({
    data: [
      {
        id: 'p',
        annexes: [
          { id: 'a-sales', purchases: false },
          { id: 'a-purchases', purchases: true }
        ]
      }
    ]
  }),
  useFiscalIssuer: () => ({ data: { providerId: 'p' } })
}))
jest.mock('../../components/settings/states', () => ({
  PermissionDenied: ({ permission }: { permission: string }) => (
    <p data-testid="denied">{permission}</p>
  ),
  LoadFailed: () => <p>load-failed</p>,
  PageLoading: () => <p>loading</p>
}))
// The texts are the keys (with the numbers they carry): the words are checked by the messages specs of both languages
jest.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => false }
    )
}))

const ALL = [
  ClientPermissions.FISCAL_VIEW,
  ClientPermissions.FINANCE_VIEW,
  ClientPermissions.FINANCE_EXPORT
]

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const page: ReactElement = (
    <QueryClientProvider client={client}>
      <FiscalAnnexesPage />
    </QueryClientProvider>
  )
  render(page)
}

const download = (): void => {
  fireEvent.click(screen.getByRole('button', { name: /download/ }))
}

describe('the screen of the annexes of the monthly return', () => {
  beforeEach(() => {
    mockFetchAnnex.mockReset()
    mockSave.mockReset()
    permissions = [...ALL]
  })

  it('offers the annexes of the provider of the issuer and keeps the file as the api wrote it', async () => {
    const bytes = new Uint8Array([0x41, 0x3b, 0x0d, 0x0a]).buffer
    mockFetchAnnex.mockResolvedValue({ bytes, notices: 'left_out=2,mystery=9' })
    renderPage()
    const options = [...screen.getByLabelText('annex').querySelectorAll('option')].map(
      option => option.value
    )
    expect(options).toEqual(['a-sales', 'a-purchases'])
    fireEvent.change(screen.getByLabelText('year'), { target: { value: '2026' } })
    fireEvent.change(screen.getByLabelText('month'), { target: { value: '1' } })
    download()
    await waitFor(() => expect(screen.getByTestId('annex-saved')).toBeTruthy())
    expect(mockFetchAnnex).toHaveBeenCalledWith({ marker: 'client' }, 's1', {
      annexId: 'a-sales',
      year: 2026,
      month: 1
    })
    // The bytes go to the file untouched and are not left in the page
    expect(mockSave).toHaveBeenCalledWith('anexo-a-sales-2026-01.csv', bytes)
    // Only the notices the screen knows, counted
    const notices = screen.getByTestId('annex-notices')
    expect(notices.textContent).toContain('notices.left_out:{"count":2}')
    expect(notices.textContent).not.toContain('mystery')
    expect(screen.getByRole('status').textContent).toContain('saved')
  })

  it('tells a refusal with its count, the first ids and what to do, and saves nothing', async () => {
    mockFetchAnnex.mockRejectedValue(
      new ApiError(409, 'CONFLICT', 'x', 'c-1', {
        reason: 'annex_refused',
        code: 'annex_purchase_document_missing',
        count: 22,
        ids: ['r1', 'r2']
      })
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('month'), { target: { value: '1' } })
    download()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('refused.annex_purchase_document_missing:{"count":22}')
    expect(screen.getByTestId('annex-refused-ids').textContent).toBe('r1r2')
    expect(alert.textContent).toContain('refused.whatToDo')
    expect(mockSave).not.toHaveBeenCalled()
  })

  it.each([
    [{ reason: 'annex_in_progress' }, 409, 'failures.in_progress'],
    [{ reason: 'annex_source_changed' }, 409, 'failures.source_changed'],
    [{}, 403, 'failures.forbidden']
  ])('says why in words for %j (%s)', async (metadata, status, text) => {
    mockFetchAnnex.mockRejectedValue(new ApiError(status, 'X', 'x', null, metadata))
    renderPage()
    fireEvent.change(screen.getByLabelText('month'), { target: { value: '1' } })
    download()
    expect((await screen.findByRole('alert')).textContent).toContain(text)
    expect(mockSave).not.toHaveBeenCalled()
  })

  it('shows the work in a status and asks for one file at a time', async () => {
    mockFetchAnnex.mockReturnValue(new Promise(() => undefined))
    renderPage()
    fireEvent.change(screen.getByLabelText('month'), { target: { value: '1' } })
    download()
    expect(await screen.findByRole('status')).toBeTruthy()
    const button = screen.getByRole('button', { name: /downloading/ })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(mockFetchAnnex).toHaveBeenCalledTimes(1)
  })

  it('asks nothing for a month that has not begun', () => {
    jest.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') })
    try {
      renderPage()
      fireEvent.change(screen.getByLabelText('year'), { target: { value: '2026' } })
      fireEvent.change(screen.getByLabelText('month'), { target: { value: '12' } })
      expect(screen.getByTestId('annex-problem').textContent).toBe('problems.future')
      const button = screen.getByRole<HTMLButtonElement>('button', { name: /download/ })
      expect(button.disabled).toBe(true)
      fireEvent.click(button)
      expect(mockFetchAnnex).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows no form to who cannot take the financial files out', () => {
    permissions = [ClientPermissions.FISCAL_VIEW, ClientPermissions.FINANCE_VIEW]
    renderPage()
    expect(screen.queryByLabelText('annex')).toBeNull()
    expect(screen.getByTestId('denied').textContent).toBe(ClientPermissions.FINANCE_EXPORT)
  })
})
