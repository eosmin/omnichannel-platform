/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'
import { SellerIndexSettleReasons } from '@platform/core/domain'

import { DsrSellerIndexPanel } from './dsr-seller-index-panel'

const mockStatus = jest.fn<Promise<unknown>, unknown[]>()
const mockSettle = jest.fn<Promise<unknown>, unknown[]>()
const mockCan = jest.fn<boolean, [string]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchDsrSellerIndexStatus: (...args: unknown[]): unknown => mockStatus(...args),
  settleDsrSellerIndexMark: (...args: unknown[]): unknown => mockSettle(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('../providers/store-context', () => ({
  useStore: () => ({ can: (permission: string): boolean => mockCan(permission) })
}))
jest.mock('next-intl', () => ({
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString() }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))
jest.mock('../settings/states', () => ({ LoadFailed: () => <p>load-failed</p> }))

const mark = (purchaseId: string, extra: object = {}): object => ({
  id: purchaseId,
  purchaseId,
  failureCode: 'seal_unreadable',
  flaggedAt: '2027-03-01T10:00:00.000Z',
  settledAt: null,
  settledBy: null,
  settleReason: null,
  needsDecision: false,
  ...extra
})
const serve = (pending: number, ...data: object[]): void => {
  mockStatus.mockResolvedValue({ pending, data, hasMore: false })
}

function renderPanel(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DsrSellerIndexPanel storeId="s1" />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockCan.mockReturnValue(true)
})

describe('the unreadable sellers of the index', () => {
  it('asks the api nothing and draws nothing without the permission of the fiscal documents AND the one of the reviewers', () => {
    for (const missing of [ClientPermissions.FISCAL_MANAGE, ClientPermissions.CUSTOMERS_DSR_REVIEW]) {
      mockCan.mockImplementation(permission => permission !== missing)
      const { container, unmount } = renderPanel()
      expect(container.textContent).toBe('')
      unmount()
    }
    expect(mockStatus).not.toHaveBeenCalled()
  })

  it('draws nothing when no row is waiting and no seller is unreadable', async () => {
    serve(0)
    const { container } = renderPanel()
    await waitFor(() => expect(mockStatus).toHaveBeenCalled())
    await waitFor(() => expect(container.textContent).toBe(''))
  })

  it('warns while rows are pending and lists the undecided ones by the short id only', async () => {
    serve(3, mark('aaaaaaaa-1111'), mark('bbbbbbbb-2222', { settledAt: '2027-03-02T10:00:00.000Z', settleReason: SellerIndexSettleReasons.KEY_LOST }))
    renderPanel()
    expect(await screen.findByText(/^pending/)).toBeTruthy()
    expect(screen.getAllByText('aaaaaaaa').length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('aaaaaaaa-1111')
    // Only the undecided one offers a decision, and its name tells it apart
    expect(screen.getAllByRole('button', { name: /^actions\.settle/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: /actions\.settle.*aaaaaaaa/ })).toBeTruthy()
    expect(screen.getByText(/^decided/).textContent).toContain('settle.reasons.key_lost')
  })

  it('offers a new decision for one taken under a key that is gone', async () => {
    serve(
      1,
      mark('cccccccc-3', {
        settledAt: '2027-03-02T10:00:00.000Z',
        settleReason: SellerIndexSettleReasons.SEAL_UNREADABLE_ACCEPTED,
        needsDecision: true
      })
    )
    renderPanel()
    expect(await screen.findByText('stale')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^actions\.settle/ })).toHaveLength(1)
  })

  it('refuses to settle without a reason and sends only the id and the code when it has one', async () => {
    serve(1, mark('aaaaaaaa-1111'))
    mockSettle.mockResolvedValue(mark('aaaaaaaa-1111'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(await screen.findByText('reason.required')).toBeTruthy()
    expect(mockSettle).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.KEY_LOST }
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() => expect(mockSettle).toHaveBeenCalledTimes(1))
    expect(mockSettle).toHaveBeenCalledWith({ marker: 'client' }, 's1', 'aaaaaaaa-1111', {
      reason: SellerIndexSettleReasons.KEY_LOST
    })
    // Whatever the answer, the state of the index is read again
    await waitFor(() => expect(mockStatus.mock.calls.length).toBeGreaterThan(1))
  })

  it('shows the refusal of the api and keeps the dialog open', async () => {
    serve(1, mark('aaaaaaaa-1111'))
    mockSettle.mockRejectedValue(new Error('conflict'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.SEAL_UNREADABLE_ACCEPTED }
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(await screen.findByText('generic-error')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'submit' })).toBeTruthy()
  })
})

describe('the settle dialog', () => {
  const open = async (): Promise<void> => {
    serve(1, mark('aaaaaaaa-1111'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.KEY_LOST }
    })
  }

  it('says in its own words that somebody decided first (a conflict)', async () => {
    mockSettle.mockRejectedValue(new ApiError(409, 'RESOURCE_CONFLICT', 'conflict'))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(await screen.findByText('outOfDate')).toBeTruthy()
    expect(screen.queryByText('generic-error')).toBeNull()
  })

  it('ignores Escape while the request is in flight and closes after it ends', async () => {
    let finish: (value: unknown) => void = () => undefined
    mockSettle.mockReturnValue(new Promise(resolve => (finish = resolve)))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() => expect(mockSettle).toHaveBeenCalled())
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    finish(mark('aaaaaaaa-1111'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
