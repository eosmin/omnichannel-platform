/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { DSR_SELLER_APPROVE_REASONS, DsrStatus } from '@platform/core/domain'

import { DsrSellerList } from './dsr-seller-list'

const mockPage = jest.fn<Promise<unknown>, unknown[]>()
const mockApprove = jest.fn<Promise<unknown>, unknown[]>()
const mockReject = jest.fn<Promise<unknown>, unknown[]>()
const mockClose = jest.fn<Promise<unknown>, unknown[]>()
const mockDownload = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  fetchDsrSellerRequestPage: (...args: unknown[]): unknown => mockPage(...args),
  approveDsrSellerRequest: (...args: unknown[]): unknown => mockApprove(...args),
  rejectDsrSellerRequest: (...args: unknown[]): unknown => mockReject(...args),
  closeDsrSellerRequest: (...args: unknown[]): unknown => mockClose(...args),
  downloadDsrSellerExport: (...args: unknown[]): unknown => mockDownload(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useFormatter: () => ({
    dateTime: (date: Date, options?: { timeZone?: string }) =>
      // The whole instant: a date read without its `T00:00:00Z` is an invalid date here, and the zone is part of what is drawn
      `${date.toISOString()}${options?.timeZone === undefined ? '' : `@${options.timeZone}`}`
  }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))
jest.mock('../settings/states', () => ({ LoadFailed: () => <p>load-failed</p> }))

const request = (id: string, status: string, extra: object = {}): object => ({
  id,
  status,
  requestedAt: '2027-03-01T10:00:00.000Z',
  deadlineAt: '2027-03-31T10:00:00.000Z',
  requestedBy: 'u1',
  reviewedBy: null,
  reviewedAt: null,
  completedAt: null,
  approvals: [],
  purchaseIds: ['p1', 'p2'],
  indexGaps: 0,
  rejectionReason: null,
  retainedRecordsSummary: null,
  notes: null,
  fileExpiresAt: null,
  ...extra
})
const DAY_MS = 24 * 60 * 60 * 1000
// The file stands for days after it is made, and is gone after its date
const standing = (): object => ({ fileExpiresAt: new Date(Date.now() + 3 * DAY_MS).toISOString() })
const gone = (): object => ({ fileExpiresAt: new Date(Date.now() - DAY_MS).toISOString() })
const serve = (...rows: object[]): void => {
  mockPage.mockResolvedValue({ data: rows, nextCursor: null, hasMore: false })
}

function renderList(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DsrSellerList storeId="s1" />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the list of the requests of the sellers', () => {
  it('says so when there are none', async () => {
    serve()
    renderList()
    expect(await screen.findByText('empty')).toBeTruthy()
  })

  it('offers approve and reject on a request under review, close and reject on an approved one, nothing on an ended one', async () => {
    serve(
      request('aaaaaaaa-1', DsrStatus.MANUAL_REVIEW),
      request('bbbbbbbb-2', DsrStatus.IN_PROGRESS),
      request('cccccccc-3', DsrStatus.COMPLETED),
      request('dddddddd-4', DsrStatus.REJECTED, {
        rejectionReason: 'reviewer_decision',
        notes: 'not_applicable'
      })
    )
    renderList()
    await screen.findByText('status.manual_review')
    expect(screen.getAllByRole('button', { name: /^actions\.approve/ })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /^actions\.close/ })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: /^actions\.reject/ })).toHaveLength(2)
    // The name of a button tells two requests apart without naming the seller
    expect(screen.getByRole('button', { name: /actions\.approve.*aaaaaaaa/ })).toBeTruthy()
    // A rejection says why, in the words of the closed list
    expect(screen.getByText(/decisionReason/).textContent).toContain('not_applicable')
    expect(document.body.textContent).not.toContain('reviewer_decision')
  })

  it('marks the records the index could not cover, and shows what a closed request kept as an inference', async () => {
    serve(
      request('aaaaaaaa-1', DsrStatus.COMPLETED, {
        indexGaps: 2,
        retainedRecordsSummary: {
          legalBasis: 'x',
          inference: true,
          purchases: 2,
          documents: 1,
          retentionEndsOn: '2037-03-01'
        }
      })
    )
    renderList()
    expect((await screen.findByText(/^indexGaps/)).textContent).toContain('"count":2')
    // A calendar day of the api is drawn in UTC, never moved by the time zone of the browser
    expect(screen.getByText(/^retained/).textContent).toContain(
      '"day":"2037-03-01T00:00:00.000Z@UTC"'
    )
    expect(screen.getByText(/inference/)).toBeTruthy()
  })

  it('draws a status it does not know as it came', async () => {
    serve(request('aaaaaaaa-1', 'something_new'))
    renderList()
    expect(await screen.findByText('something_new')).toBeTruthy()
  })

  it('approves only with the box ticked and a reason of the closed list', async () => {
    serve(request('aaaaaaaa-1', DsrStatus.MANUAL_REVIEW))
    mockApprove.mockResolvedValueOnce({})
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.approve/ }))
    const reason = await screen.findByLabelText('reason.label')
    expect(
      Array.from(reason.querySelectorAll('option')).map(option => option.getAttribute('value'))
    ).toEqual(['', ...DSR_SELLER_APPROVE_REASONS])
    expect(screen.queryAllByRole('textbox')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    expect(mockApprove).not.toHaveBeenCalled()
    fireEvent.change(reason, { target: { value: 'identity_verified' } })
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    expect(mockApprove).not.toHaveBeenCalled()
    expect(screen.getByText('approve.confirmRequired')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    await waitFor(() => expect(mockApprove).toHaveBeenCalledTimes(1))
    expect(mockApprove.mock.calls[0]?.slice(2)).toStrictEqual([
      'aaaaaaaa-1',
      { confirm: true, reason: 'identity_verified' }
    ])
  })

  it('moves the focus to the field that is wrong, and ties the box to its error', async () => {
    serve(request('aaaaaaaa-1', DsrStatus.MANUAL_REVIEW))
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.approve/ }))
    const reason = await screen.findByLabelText('reason.label')
    expect(document.activeElement).toBe(reason)
    screen.getByRole('button', { name: 'approve.submit' }).focus()
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    expect(document.activeElement).toBe(reason)
    expect(reason.getAttribute('aria-invalid')).toBe('true')
    fireEvent.change(reason, { target: { value: 'identity_verified' } })
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    const box = screen.getByRole('checkbox')
    expect(document.activeElement).toBe(box)
    expect(box.getAttribute('aria-invalid')).toBe('true')
    const error = screen.getByText('approve.confirmRequired')
    expect(box.getAttribute('aria-describedby')).toBe(error.getAttribute('id'))
  })

  it('rejects with the reason alone and shows a refusal of the api without closing the dialog', async () => {
    serve(request('aaaaaaaa-1', DsrStatus.IN_PROGRESS))
    mockReject.mockRejectedValueOnce(new Error('boom'))
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.reject/ }))
    fireEvent.change(await screen.findByLabelText('reason.label'), {
      target: { value: 'duplicate_request' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'reject.submit' }))
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    expect(mockReject.mock.calls[0]?.slice(2)).toStrictEqual([
      'aaaaaaaa-1',
      { reason: 'duplicate_request' }
    ])
    expect(screen.getByLabelText('reason.label')).toBeTruthy()
  })

  it('closes with the reason alone', async () => {
    serve(request('aaaaaaaa-1', DsrStatus.IN_PROGRESS))
    mockClose.mockResolvedValueOnce({})
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.close/ }))
    fireEvent.change(await screen.findByLabelText('reason.label'), {
      target: { value: 'legal_retention' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'close.submit' }))
    await waitFor(() => expect(mockClose).toHaveBeenCalledTimes(1))
    expect(mockClose.mock.calls[0]?.slice(2)).toStrictEqual([
      'aaaaaaaa-1',
      { reason: 'legal_retention' }
    ])
  })

  it('offers the file only while there is one: not before it is made, not after it expired, not on a request that handed nothing over', async () => {
    serve(
      request('a1111111-0000', String(DsrStatus.IN_PROGRESS), standing()),
      request('b2222222-0000', String(DsrStatus.COMPLETED), standing()),
      request('c3333333-0000', String(DsrStatus.MANUAL_REVIEW)),
      request('d4444444-0000', String(DsrStatus.REJECTED)),
      // Approved and not made yet (the file is made once a day)
      request('e5555555-0000', String(DsrStatus.IN_PROGRESS)),
      // Closed with nothing delivered, and one whose file expired
      request('f6666666-0000', String(DsrStatus.COMPLETED)),
      request('g7777777-0000', String(DsrStatus.COMPLETED), gone())
    )
    renderList()
    await screen.findAllByRole('row')
    const downloads = screen.getAllByRole('button', { name: /^actions\.download/ })
    expect(downloads).toHaveLength(2)
    expect(downloads[0]?.textContent).toContain('a1111111')
    expect(downloads[1]?.textContent).toContain('b2222222')
    fireEvent.click(downloads[0] as HTMLElement)
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.queryByTestId('dsr-seller-password')).toBeNull()
  })

  it('says what the file is doing in its row: being made, ready until a day, expired on a day, and nothing for a closed request with none', async () => {
    serve(
      request('a1111111-0000', String(DsrStatus.IN_PROGRESS)),
      request('b2222222-0000', String(DsrStatus.IN_PROGRESS), standing()),
      request('c3333333-0000', String(DsrStatus.COMPLETED), gone()),
      request('d4444444-0000', String(DsrStatus.COMPLETED)),
      request('e5555555-0000', String(DsrStatus.MANUAL_REVIEW))
    )
    renderList()
    await screen.findAllByRole('row')
    expect(screen.getAllByText('file.preparing')).toHaveLength(1)
    expect(screen.getAllByText(/^file\.ready:/)).toHaveLength(1)
    expect(screen.getAllByText(/^file\.expired:/)).toHaveLength(1)
    // The day is the one the api sent, drawn by the formatter
    expect(screen.getByText(/^file\.ready:/).textContent).toContain('"day":"20')
  })

  const openFile = async (): Promise<void> => {
    serve(request('a1111111-0000', String(DsrStatus.IN_PROGRESS), standing()))
    renderList()
    fireEvent.click(await screen.findByRole('button', { name: /^actions\.download/ }))
    await screen.findByRole('dialog')
  }

  it('takes the dialog away with the password when the person says done', async () => {
    mockDownload.mockResolvedValue({
      url: 'https://bucket.example.com/f.zip',
      filename: 'export.zip',
      expiresInSeconds: 300,
      fileExpiresAt: '2027-03-01T00:00:00.000Z',
      password: 'Zx9-secret'
    })
    await openFile()
    fireEvent.click(screen.getByRole('button', { name: 'submit' }))
    expect((await screen.findByTestId<HTMLInputElement>('dsr-seller-password')).value).toBe(
      'Zx9-secret'
    )
    fireEvent.click(screen.getByRole('button', { name: 'done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByTestId('dsr-seller-password')).toBeNull()
    expect(document.body.textContent).not.toContain('Zx9-secret')
  })

  it('closes on cancel before anything was asked, and asks nothing', async () => {
    await openFile()
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mockDownload).not.toHaveBeenCalled()
  })
})
