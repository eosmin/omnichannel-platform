/**
 * @jest-environment jsdom
 */
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'
import { SellerIndexSettleReasons } from '@platform/core/domain'

import { createQueryClient } from '../../lib/query-client'

import { DsrSellerIndexPanel } from './dsr-seller-index-panel'
import { SETTLE_STUCK_MS, settleReasonOf } from './dsr-seller-settle-dialog'

const mockStatus = jest.fn<Promise<unknown>, unknown[]>()
const mockSettle = jest.fn<Promise<unknown>, unknown[]>()
const mockCan = jest.fn<boolean, [string]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchDsrSellerIndexStatus: (...args: unknown[]): unknown => mockStatus(...args),
  settleDsrSellerIndexMark: (...args: unknown[]): unknown => mockSettle(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
const mockErrorText = jest.fn((_error: unknown, _options?: unknown): string => 'generic-error')
jest.mock('../../lib/use-error-text', () => ({
  useErrorText:
    () =>
    (error: unknown, options?: unknown): string =>
      mockErrorText(error, options)
}))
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

// The status is read once per test, with no retry of the read (the app retries a 5xx, which a test must not wait for); the mutations keep the
// defaults of the library, so what the hook sets itself is what the tests see
function realClient(): QueryClient {
  const client = createQueryClient()
  const defaults = client.getDefaultOptions()
  client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry: false } })
  return client
}

function renderPanel(client = realClient()): ReturnType<typeof render> {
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
    for (const missing of [
      ClientPermissions.FISCAL_MANAGE,
      ClientPermissions.CUSTOMERS_DSR_REVIEW
    ]) {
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
    serve(
      3,
      mark('aaaaaaaa-1111'),
      mark('bbbbbbbb-2222', {
        settledAt: '2027-03-02T10:00:00.000Z',
        settleReason: SellerIndexSettleReasons.KEY_LOST
      })
    )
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

  it('says that ALL the permissions are needed when the api refuses the settling for lack of them', async () => {
    serve(1, mark('aaaaaaaa-1111'))
    mockSettle.mockRejectedValue(
      new ApiError(403, 'PERMISSION_DENIED', 'x', null, { required: ['a:b', 'c:d'] })
    )
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.KEY_LOST }
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() =>
      expect(mockErrorText).toHaveBeenCalledWith(expect.any(ApiError), { allOf: true })
    )
  })

  it('lets the person leave a request that never answers, after a while', async () => {
    jest.useFakeTimers()
    try {
      mockSettle.mockReturnValue(new Promise(() => undefined))
      await open()
      fireEvent.click(screen.getByRole('button', { name: 'submit' }))
      // The library hands its state to React on a timer of its own
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'cancel' }).disabled).toBe(true)
      act(() => {
        jest.advanceTimersByTime(SETTLE_STUCK_MS - 1)
      })
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'cancel' }).disabled).toBe(true)
      act(() => {
        jest.advanceTimersByTime(1)
      })
      const cancel = screen.getByRole<HTMLButtonElement>('button', { name: 'cancel' })
      expect(cancel.disabled).toBe(false)
      fireEvent.click(cancel)
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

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

describe('what the panel does when something fails or is odd', () => {
  const settleWith = async (reason: string): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: reason } })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
  }

  it('says the status could not be read and offers to try again', async () => {
    mockStatus.mockRejectedValueOnce(new Error('down')).mockResolvedValue({
      pending: 1,
      data: [mark('aaaaaaaa-1111')],
      hasMore: false
    })
    renderPanel()
    expect(await screen.findByText('load-failed')).toBeTruthy()
  })

  it('keeps the old rows and says they may be out of date when the read after a decision fails', async () => {
    mockStatus
      .mockResolvedValueOnce({ pending: 1, data: [mark('aaaaaaaa-1111')], hasMore: false })
      .mockRejectedValue(new Error('down'))
    mockSettle.mockResolvedValue(mark('aaaaaaaa-1111'))
    renderPanel()
    await settleWith(SellerIndexSettleReasons.KEY_LOST)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('refreshFailed')
    expect(screen.getAllByText('aaaaaaaa').length).toBeGreaterThan(0)
    mockStatus.mockResolvedValue({ pending: 0, data: [], hasMore: false })
    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('says there are more unreadable sellers than the list shows', async () => {
    mockStatus.mockResolvedValue({ pending: 1, data: [mark('aaaaaaaa-1111')], hasMore: true })
    renderPanel()
    expect(await screen.findByText('hasMore')).toBeTruthy()
  })

  it('words a decision with no reason without a dangling colon, and draws a code it does not know as it came', async () => {
    serve(
      0,
      mark('aaaaaaaa-1111', { settledAt: '2027-03-02T10:00:00.000Z', settleReason: null }),
      mark('bbbbbbbb-2222', { settledAt: '2027-03-02T10:00:00.000Z', settleReason: 'x_new_reason' })
    )
    renderPanel()
    expect((await screen.findByText(/^decidedNoReason/)).textContent).not.toContain('reason')
    expect(screen.getByText(/^decided:/).textContent).toContain('x_new_reason')
    // Both were decided under the current key: nothing to decide again
    expect(screen.queryByRole('button', { name: /^actions\.settle/ })).toBeNull()
  })

  it('knows only the reasons of the closed list', () => {
    expect(settleReasonOf('free text')).toBeUndefined()
    expect(settleReasonOf('')).toBeUndefined()
    expect(settleReasonOf(SellerIndexSettleReasons.KEY_LOST)).toBe(
      SellerIndexSettleReasons.KEY_LOST
    )
  })

  it('puts the focus on the reason when the dialog opens and back on it when none was chosen', async () => {
    serve(1, mark('aaaaaaaa-1111'))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')))
    ;(document.activeElement as HTMLElement).blur()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')))
  })

  it('moves the focus to the title of the section after a decision, when the button of the row is gone', async () => {
    mockStatus
      .mockResolvedValueOnce({ pending: 1, data: [mark('aaaaaaaa-1111')], hasMore: false })
      .mockResolvedValue({
        pending: 0,
        data: [
          mark('aaaaaaaa-1111', { settledAt: '2027-03-02T10:00:00.000Z', settleReason: 'key_lost' })
        ],
        hasMore: false
      })
    mockSettle.mockResolvedValue(mark('aaaaaaaa-1111'))
    renderPanel()
    await settleWith(SellerIndexSettleReasons.KEY_LOST)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'title' }))
    )
    expect(screen.queryByRole('button', { name: /^actions\.settle/ })).toBeNull()
  })

  it('returns the focus to the button when the dialog is cancelled', async () => {
    serve(1, mark('aaaaaaaa-1111'))
    renderPanel()
    const opener = await screen.findByRole('button', { name: /^actions\.settle/ })
    opener.focus()
    fireEvent.click(opener)
    fireEvent.click(await screen.findByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})

describe('what the settle leaves behind (the library defaults, as the app sets them for mutations)', () => {
  it('sends one call when the api fails, and keeps nothing of the call once the dialog is gone', async () => {
    const client = realClient()
    serve(1, mark('aaaaaaaa-1111'))
    mockSettle.mockRejectedValue(new Error('down'))
    const view = renderPanel(client)
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.KEY_LOST }
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(await screen.findByText('generic-error')).toBeTruthy()
    expect(mockSettle).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // The id and the reason are not kept after the dialog: the cache collects the mutation at once
    await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0))
    view.unmount()
    expect(client.getMutationCache().getAll()).toHaveLength(0)
  })

  it('keeps nothing of a decision that went through', async () => {
    const client = realClient()
    serve(1, mark('aaaaaaaa-1111'))
    mockSettle.mockResolvedValue(mark('aaaaaaaa-1111'))
    renderPanel(client)
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.settle/ }))
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: SellerIndexSettleReasons.KEY_LOST }
    })
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0))
  })
})
