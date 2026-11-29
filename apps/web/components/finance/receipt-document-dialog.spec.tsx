/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError, type PurchaseOrderView, type PurchaseReceiptView } from '@platform/api-client'
import {
  PurchaseAnnexExclusions,
  PurchaseConflicts,
  PurchaseRectificationReasons
} from '@platform/core/domain'

import { ReceiptDocumentDialog } from './receipt-document-dialog'

const mockComplete = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  completePurchaseReceiptDocument: (...args: unknown[]): unknown => mockComplete(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../providers/store-context', () => ({ useStore: () => ({ storeId: 's1' }) }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useFormatter: () => ({
    dateTime: (date: Date) => date.toISOString().slice(0, 7),
    list: (items: string[]) => items.join(' + ')
  }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const order = { id: 'o1' } as unknown as PurchaseOrderView
// A receipt that credits no tax: it may be left out of the annex, which is the simplest body to send
const receipt = { id: 'r1', taxCreditable: false } as unknown as PurchaseReceiptView

const exportedRefusal = (): ApiError =>
  new ApiError(409, 'resource_conflict', 'conflict', null, {
    conflict: PurchaseConflicts.DOCUMENT_EXPORTED,
    months: ['2027-01', '2027-02']
  })

function renderDialog(open = true): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const tree = (isOpen: boolean): React.ReactElement => (
    <QueryClientProvider client={client}>
      <ReceiptDocumentDialog
        order={order}
        receipt={receipt}
        open={isOpen}
        onOpenChange={() => undefined}
      />
    </QueryClientProvider>
  )
  const result = render(tree(open))
  const rerender = result.rerender
  return Object.assign(result, {
    rerender: (isOpen: unknown) => rerender(tree(isOpen === true))
  })
}

const leaveOut = (): void => {
  fireEvent.change(screen.getByLabelText('leaveOut.label'), {
    target: { value: PurchaseAnnexExclusions.NOT_DEDUCTIBLE }
  })
}
const save = (name = 'save'): void => {
  fireEvent.click(screen.getByRole('button', { name }))
}
const sentInput = (call: number): unknown => mockComplete.mock.calls[call]?.[4]

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the dialog of the document of a receipt, when an exported annex held it', () => {
  it('asks for the reason, names the months and puts the focus on the select', async () => {
    mockComplete.mockRejectedValueOnce(exportedRefusal())
    renderDialog()
    leaveOut()
    save()
    const reason = await screen.findByLabelText('rectify.reason.label')
    expect(document.activeElement).toBe(reason)
    expect(screen.getByRole('alert').textContent).toContain('2027-01 + 2027-02')
    // The closed list, and nothing to type
    expect(
      Array.from(reason.querySelectorAll('option')).map(option => option.getAttribute('value'))
    ).toEqual(['', ...Object.values(PurchaseRectificationReasons)])
    expect(screen.getByRole('button', { name: 'rectify.save' })).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('does not send without a reason, says so and puts the focus on the select', async () => {
    mockComplete.mockRejectedValueOnce(exportedRefusal())
    renderDialog()
    leaveOut()
    save()
    const reason = await screen.findByLabelText('rectify.reason.label')
    screen.getByRole('button', { name: 'rectify.save' }).focus()
    save('rectify.save')
    expect(mockComplete).toHaveBeenCalledTimes(1)
    expect(reason.getAttribute('aria-invalid')).toBe('true')
    expect(reason.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.activeElement).toBe(reason)
    // A second try without a reason moves the focus back
    screen.getByRole('button', { name: 'rectify.save' }).focus()
    save('rectify.save')
    expect(mockComplete).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(reason)
  })

  it('sends the same input with the reason', async () => {
    mockComplete.mockRejectedValueOnce(exportedRefusal()).mockResolvedValueOnce(order)
    renderDialog()
    leaveOut()
    save()
    const reason = await screen.findByLabelText('rectify.reason.label')
    fireEvent.change(reason, { target: { value: PurchaseRectificationReasons.DATA_ENTRY_ERROR } })
    save('rectify.save')
    await waitFor(() => expect(mockComplete).toHaveBeenCalledTimes(2))
    expect(sentInput(0)).toEqual({ annexExclusion: PurchaseAnnexExclusions.NOT_DEDUCTIBLE })
    expect(sentInput(1)).toEqual({
      annexExclusion: PurchaseAnnexExclusions.NOT_DEDUCTIBLE,
      rectification: { reason: PurchaseRectificationReasons.DATA_ENTRY_ERROR }
    })
  })

  it('shows the generic message of a 403 and does not try again by itself', async () => {
    mockComplete
      .mockRejectedValueOnce(exportedRefusal())
      .mockRejectedValueOnce(new ApiError(403, 'permission_denied', 'no'))
    renderDialog()
    leaveOut()
    save()
    const reason = await screen.findByLabelText('rectify.reason.label')
    fireEvent.change(reason, {
      target: { value: PurchaseRectificationReasons.SUPPLIER_CORRECTION }
    })
    save('rectify.save')
    await waitFor(() => expect(screen.getByText('generic-error')).toBeTruthy())
    expect(mockComplete).toHaveBeenCalledTimes(2)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(mockComplete).toHaveBeenCalledTimes(2)
  })

  it('shows the generic message of any other refusal, with no rectification', async () => {
    mockComplete.mockRejectedValueOnce(new ApiError(500, 'internal_error', 'boom'))
    renderDialog()
    leaveOut()
    save()
    await waitFor(() => expect(screen.getByText('generic-error')).toBeTruthy())
    expect(screen.queryByLabelText('rectify.reason.label')).toBeNull()
  })

  it('keeps no reason once the dialog is closed and opened again', async () => {
    mockComplete.mockRejectedValueOnce(exportedRefusal())
    const view = renderDialog()
    leaveOut()
    save()
    const reason = await screen.findByLabelText('rectify.reason.label')
    fireEvent.change(reason, {
      target: { value: PurchaseRectificationReasons.ACCOUNTANT_INSTRUCTION }
    })
    view.rerender(false)
    expect(screen.queryByLabelText('rectify.reason.label')).toBeNull()
    view.rerender(true)
    expect(screen.queryByLabelText('rectify.reason.label')).toBeNull()
    expect(screen.getByLabelText<HTMLSelectElement>('leaveOut.label').value).toBe('')
  })
})
