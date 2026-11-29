/**
 * @jest-environment jsdom
 */
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ExcludedSubjectVoidReasons } from '@platform/core/domain'

import { createQueryClient } from '../../lib/query-client'

import { ExcludedSubjectList } from './excluded-subject-list'

const mockPage = jest.fn<Promise<unknown>, unknown[]>()
const mockVoid = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchExcludedSubjectPurchasePage: (...args: unknown[]): unknown => mockPage(...args),
  voidExcludedSubjectPurchase: (...args: unknown[]): unknown => mockVoid(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../providers/store-context', () => ({ useStore: () => ({ storeId: 's1' }) }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('../../lib/finance/use-money', () => ({ useMoney: () => (cents: number) => `$${cents}` }))
jest.mock('../settings/states', () => ({ LoadFailed: () => <p>load-failed</p> }))
jest.mock('next-intl', () => ({
  useFormatter: () => ({
    dateTime: (date: Date) => date.toISOString().slice(0, 10),
    list: (items: string[]) => items.join(' + ')
  }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const row = (
  id: string,
  purchasedOn: string,
  voided = false,
  nameMasked: string | null = 'J*** P***'
): object => ({
  id,
  purchasedOn,
  seller: { nameMasked, documentType: '13', documentMasked: '****5678' },
  lines: [{}],
  amountCents: 1000,
  incomeTaxWithheldCents: 100,
  vatWithheldCents: 0,
  void: voided
    ? { reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR, voidedAt: '2027-03-02T10:00:00.000Z' }
    : null
})

function renderList(): ReturnType<typeof render> {
  const client: QueryClient = createQueryClient()
  const defaults = client.getDefaultOptions()
  client.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry: false } })
  return render(
    <QueryClientProvider client={client}>
      <ExcludedSubjectList storeId="s1" />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the list of the purchases from an excluded subject', () => {
  it('names each button of void with the day of its purchase, so two of them are told apart', async () => {
    mockPage.mockResolvedValue({
      data: [row('p1', '2027-03-01'), row('p2', '2027-02-20'), row('p3', '2027-02-10', true)],
      nextCursor: null,
      hasMore: false
    })
    renderList()
    const buttons = await screen.findAllByRole('button', { name: /^voidActionLabel/ })
    // The voided one has no button; the other two are named by their day
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.getAttribute('aria-label')).toContain('2027-03-01')
    expect(buttons[1]?.getAttribute('aria-label')).toContain('2027-02-20')
  })

  it('tells two purchases of the same day apart by the short id in the name of their buttons', async () => {
    mockPage.mockResolvedValue({
      data: [row('aaaaaaaa-1', '2027-03-01'), row('bbbbbbbb-2', '2027-03-01')],
      nextCursor: null,
      hasMore: false
    })
    renderList()
    const names = (await screen.findAllByRole('button', { name: /^voidActionLabel/ })).map(button =>
      button.getAttribute('aria-label')
    )
    expect(new Set(names).size).toBe(2)
    expect(names[0]).toContain('aaaaaaaa')
    expect(names[0]).toContain('J*** P***')
    expect(names[1]).toContain('bbbbbbbb')
  })

  it('says the seller is not available when the mask is missing, never "null"', async () => {
    mockPage.mockResolvedValue({
      data: [row('aaaaaaaa-1', '2027-03-01', false, null)],
      nextCursor: null,
      hasMore: false
    })
    renderList()
    const label = (await screen.findByRole('button', { name: /^voidActionLabel/ })).getAttribute(
      'aria-label'
    )
    expect(label).toContain('noMask')
    expect(label).not.toContain('null')
  })

  it('puts the focus on the title of the list after a purchase is voided, since its button is gone', async () => {
    mockPage
      .mockResolvedValueOnce({ data: [row('p1', '2027-03-01')], nextCursor: null, hasMore: false })
      .mockResolvedValue({
        data: [row('p1', '2027-03-01', true)],
        nextCursor: null,
        hasMore: false
      })
    mockVoid.mockResolvedValue({})
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^voidActionLabel/ }))
    fireEvent.change(await screen.findByLabelText('void.reason.label'), {
      target: { value: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR }
    })
    fireEvent.click(screen.getByRole('button', { name: 'void.submit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'title' }))
    )
    expect(screen.queryByRole('button', { name: /^voidActionLabel/ })).toBeNull()
  })

  it('gives the focus back to the button of the row when the dialog is cancelled', async () => {
    mockPage.mockResolvedValue({
      data: [row('p1', '2027-03-01')],
      nextCursor: null,
      hasMore: false
    })
    renderList()
    const opener = await screen.findByRole('button', { name: /^voidActionLabel/ })
    opener.focus()
    fireEvent.click(opener)
    fireEvent.click(await screen.findByRole('button', { name: 'void.cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })
})
