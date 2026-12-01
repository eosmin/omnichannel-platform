/**
 * @jest-environment jsdom
 */
import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { ApiError, type FinancePostingView } from '@platform/api-client'
import {
  FinanceEventKind,
  FinanceLimits,
  FinancePostingFailureReason,
  FinanceSourceType
} from '@platform/core/domain'

import { createQueryClient } from '../../lib/query-client'
import { toast } from '../../lib/toast'
import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { PostingsPanel } from './postings-panel'

const mockFetch = jest.fn<Promise<unknown>, unknown[]>()
const mockDismiss = jest.fn<Promise<unknown>, unknown[]>()
let mockPermissions: string[] = []

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchFinancePostingPage: (...args: unknown[]): unknown => mockFetch(...args),
  dismissFinancePosting: (...args: unknown[]): unknown => mockDismiss(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../providers/store-context', () => ({
  useStore: () => ({
    storeId: 's1',
    can: (permission: string) => mockPermissions.includes(permission)
  })
}))
jest.mock('../../lib/use-error-text', () => ({
  useErrorText: () => () => 'generic-error',
  useCodeText: () => (code: string) => `code:${code}`
}))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString().slice(0, 10) }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      {
        has: (key: string) =>
          key.startsWith('reasons.') || key === 'kinds.sale' || key === 'sources.order'
      }
    )
}))

const POST_MANUAL = 'finance:post_manual'
const view = (id: string, reason: string): FinancePostingView => ({
  id,
  sourceType: 'order',
  sourceId: `o-${id}`,
  eventKind: 'sale',
  reason,
  attempts: 2,
  createdAt: '2027-01-02T00:00:00.000Z',
  updatedAt: '2027-01-03T00:00:00.000Z'
})
const REFUNDED = FinancePostingFailureReason.PAYMENT_REFUNDED as string
const OTHER = FinancePostingFailureReason.ROLE_NOT_MAPPED as string
// The event is said in words of the page (kinds.*, sources.*), with the first characters of the source to tell two rows apart
const eventOf = (id: string): string =>
  `event:${JSON.stringify({ kind: 'kinds.sale', source: 'sources.order', ref: `o-${id}`.slice(0, 8) })}`
const eventName = eventOf('f1')
const dismissName = `dismiss.action:${JSON.stringify({ event: eventName })}`

let client = createQueryClient()
function renderPanel(): ReturnType<typeof render> {
  client = createQueryClient()
  return render(
    <QueryClientProvider client={client}>
      <PostingsPanel />
    </QueryClientProvider>
  )
}
const cached = (): number => client.getMutationCache().getAll().length
const listOf = (...rows: FinancePostingView[]): unknown => ({
  data: rows,
  nextCursor: null,
  hasMore: false
})
const open = async (): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name: dismissName }))
}
const type = (reason: string): void => {
  fireEvent.change(screen.getByLabelText('reason'), { target: { value: reason } })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPermissions = [POST_MANUAL]
})

describe('the list of postings the books could not make', () => {
  it('says in words why each one failed, by its reason code', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    renderPanel()
    expect(await screen.findByText(`reasons.${REFUNDED}`)).toBeTruthy()
  })

  it('never shows the codes of the books: the event and its source are said in words, and a code it does not know is said generically', async () => {
    mockFetch.mockResolvedValue(
      listOf(view('f1', REFUNDED), {
        ...view('f2', REFUNDED),
        sourceType: 'order',
        eventKind: 'order_delivered'
      })
    )
    renderPanel()
    await screen.findAllByRole('listitem')
    expect(document.body.textContent).not.toContain('order_delivered')
    expect(document.body.textContent).toContain('kinds.unknown')
  })

  it('tells each dismiss button apart for a reader of the screen: two failures of one kind have two names', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED), view('f2', REFUNDED)))
    renderPanel()
    await screen.findAllByRole('listitem')
    const names = screen
      .getAllByRole('button', { name: /^dismiss\.action/ })
      .map(button => button.getAttribute('aria-label'))
    expect(names).toHaveLength(2)
    expect(new Set(names).size).toBe(2)
  })

  it('offers to dismiss only the failure of a refunded payment', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED), view('f2', OTHER)))
    renderPanel()
    await screen.findByText(`reasons.${REFUNDED}`)
    expect(screen.getAllByRole('button', { name: dismissName })).toHaveLength(1)
    const rows = screen.getAllByRole('listitem')
    expect(within(rows[1] as HTMLElement).queryByRole('button', { name: dismissName })).toBeNull()
    expect(within(rows[1] as HTMLElement).getByRole('button', { name: 'retry' })).toBeTruthy()
    // Trying again can never post a refunded payment: its row has no retry
    expect(within(rows[0] as HTMLElement).queryByRole('button', { name: 'retry' })).toBeNull()
  })

  it('hides the button from whoever cannot post by hand', async () => {
    mockPermissions = []
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    renderPanel()
    await screen.findByText(`reasons.${REFUNDED}`)
    expect(screen.queryByRole('button', { name: dismissName })).toBeNull()
  })

  it('does not send without a reason and says so', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    renderPanel()
    await open()
    type('   ')
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(mockDismiss).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        `problems.empty:${JSON.stringify({ max: FinanceLimits.DISMISS_REASON_MAX_LENGTH })}`
      )
    ).toBeTruthy()
  })

  it('does not send a reason over the limit of the api', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    renderPanel()
    await open()
    type('x'.repeat(FinanceLimits.DISMISS_REASON_MAX_LENGTH + 1))
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect(mockDismiss).not.toHaveBeenCalled()
  })

  it('sends the trimmed reason once, reads the list again and puts the focus on the title', async () => {
    mockFetch.mockResolvedValueOnce(listOf(view('f1', REFUNDED))).mockResolvedValue(listOf())
    mockDismiss.mockResolvedValueOnce(undefined)
    renderPanel()
    await open()
    type('  Booked by hand  ')
    const send = screen.getByRole('button', { name: 'submit' })
    fireEvent.click(send)
    fireEvent.click(send)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('done'))
    expect(mockDismiss).toHaveBeenCalledTimes(1)
    expect(mockDismiss.mock.calls[0]?.[2]).toBe('f1')
    expect(mockDismiss.mock.calls[0]?.[3]).toEqual({ reason: 'Booked by hand' })
    await screen.findByTestId('finance-postings-empty')
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 }))
    )
  })

  it('shows the refusal of the api and keeps the dialog and the text', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    mockDismiss.mockRejectedValueOnce(new ApiError(404, 'resource_not_found', 'gone', null, {}))
    renderPanel()
    await open()
    type('Booked by hand')
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    // Closed by someone else: the list is read again, so the row that is gone leaves the screen
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText<HTMLInputElement>('reason').value).toBe('Booked by hand')
    expect(toast.success).not.toHaveBeenCalled()
  })

  // The reason is free text that can name a customer: no mutation (and so no variables) outlives its answer
  it('keeps no mutation, and so no reason, in the cache after it succeeds', async () => {
    mockFetch.mockResolvedValueOnce(listOf(view('f1', REFUNDED))).mockResolvedValue(listOf())
    mockDismiss.mockResolvedValueOnce(undefined)
    renderPanel()
    await open()
    type('Customer Name paid back')
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('done'))
    await waitFor(() => expect(cached()).toBe(0))
  })

  it('keeps no mutation in the cache after a refusal, with the dialog still open', async () => {
    mockFetch.mockResolvedValue(listOf(view('f1', REFUNDED)))
    mockDismiss.mockRejectedValueOnce(new ApiError(404, 'resource_not_found', 'gone', null, {}))
    renderPanel()
    await open()
    type('Customer Name paid back')
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    await screen.findByRole('alert')
    await waitFor(() => expect(cached()).toBe(0))
  })
})

// A kind or a source the books can name must have its words in both languages, or the row would say "unknown" for a thing the page knows
describe.each([
  ['es', es],
  ['en', en]
] as const)('the words of the events in %s', (_locale, messages) => {
  const postings = (messages as { finance: { postings: { kinds: object; sources: object } } })
    .finance.postings
  it('cover every kind of event and every kind of source of the books, and one generic fallback', () => {
    for (const kind of Object.values(FinanceEventKind)) expect(postings.kinds).toHaveProperty(kind)
    for (const source of Object.values(FinanceSourceType)) {
      expect(postings.sources).toHaveProperty(source)
    }
    expect(postings.kinds).toHaveProperty('unknown')
    expect(postings.sources).toHaveProperty('unknown')
  })
})
