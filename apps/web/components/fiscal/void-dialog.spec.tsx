/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError, type FiscalDocumentView } from '@platform/api-client'
import { FiscalConflictReasons, PurchaseRectificationReasons } from '@platform/core/domain'

import { VoidDialog } from './void-dialog'

const mockVoid = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('../../lib/fiscal/use-fiscal', () => ({
  useFiscalProviders: () => ({ data: [], isError: false, refetch: jest.fn() }),
  useFiscalDocuments: () => ({ data: undefined }),
  useVoidFiscalDocument: () => ({ mutateAsync: (...args: unknown[]) => mockVoid(...args) })
}))
jest.mock('../../lib/fiscal/use-fiscal-error-text', () => ({
  useFiscalErrorText: () => () => 'generic-error'
}))
jest.mock('../../lib/finance/use-money', () => ({ useMoney: () => (cents: number) => `$${cents}` }))
jest.mock('../providers/store-context', () => ({ useStore: () => ({ storeId: 's1' }) }))
jest.mock('../shared/destructive-action', () => ({
  useDestructiveAction:
    () =>
    (_key: string, request: { onConfirm: () => Promise<void> }): Promise<void> =>
      request.onConfirm()
}))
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
      { has: () => false }
    )
}))

const document_ = {
  id: 'd1',
  providerId: 'prov',
  sequenceNumber: 7,
  totalCents: 1000
} as unknown as FiscalDocumentView

const exportedRefusal = (): ApiError =>
  new ApiError(409, 'fiscal_document_invalid_transition', 'conflict', null, {
    reason: FiscalConflictReasons.PURCHASE_INVOICE_EXPORTED,
    months: ['2027-01']
  })

const renderDialog = (onOpenChange: (open: boolean) => void = () => undefined): void => {
  render(<VoidDialog document={document_} open onOpenChange={onOpenChange} />)
}
const fillReason = (): void => {
  fireEvent.change(screen.getByLabelText('reason'), { target: { value: 'wrong amount' } })
}
const submit = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'submit' }))
}
const sentBody = (call: number): unknown =>
  (mockVoid.mock.calls[call]?.[0] as { body: unknown } | undefined)?.body

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the dialog that voids a fiscal document, for the invoice of an exported record', () => {
  it('never asks for a rectification in advance: the first body is the reason alone', async () => {
    mockVoid.mockResolvedValueOnce({})
    renderDialog()
    expect(screen.queryByLabelText('rectify.reason.label')).toBeNull()
    fillReason()
    submit()
    await waitFor(() => expect(mockVoid).toHaveBeenCalledTimes(1))
    expect(sentBody(0)).toEqual({ reason: 'wrong amount' })
  })

  it('asks for the reason of the rectification when the api says an export held the record', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal())
    renderDialog()
    fillReason()
    submit()
    const reason = await screen.findByLabelText('rectify.reason.label')
    expect(document.activeElement).toBe(reason)
    expect(screen.getByText(/rectify\.notice/).textContent).toContain('2027-01')
    expect(
      Array.from(reason.querySelectorAll('option')).map(option => option.getAttribute('value'))
    ).toEqual(['', ...Object.values(PurchaseRectificationReasons)])
  })

  it('does not send without it, and sends the same body with it', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal()).mockResolvedValueOnce({})
    renderDialog()
    fillReason()
    submit()
    const reason = await screen.findByLabelText('rectify.reason.label')
    submit()
    expect(mockVoid).toHaveBeenCalledTimes(1)
    expect(reason.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(reason)
    fireEvent.change(reason, { target: { value: PurchaseRectificationReasons.DATA_ENTRY_ERROR } })
    submit()
    await waitFor(() => expect(mockVoid).toHaveBeenCalledTimes(2))
    expect(sentBody(1)).toEqual({
      reason: 'wrong amount',
      rectification: { reason: PurchaseRectificationReasons.DATA_ENTRY_ERROR }
    })
  })

  it('says the 403 of the rectification in its own words', async () => {
    mockVoid
      .mockRejectedValueOnce(exportedRefusal())
      .mockRejectedValueOnce(new ApiError(403, 'permission_denied', 'no'))
    renderDialog()
    fillReason()
    submit()
    fireEvent.change(await screen.findByLabelText('rectify.reason.label'), {
      target: { value: PurchaseRectificationReasons.DATA_ENTRY_ERROR }
    })
    submit()
    expect((await screen.findByText('rectify.forbidden')).getAttribute('role')).toBe('alert')
  })

  it('ignores Escape while the request is in flight, and closes it again once it ends', async () => {
    let finish: (value: unknown) => void = () => undefined
    mockVoid.mockReturnValue(new Promise(resolve => (finish = resolve)))
    const onOpenChange = jest.fn()
    renderDialog(onOpenChange)
    fillReason()
    submit()
    await waitFor(() => expect(mockVoid).toHaveBeenCalled())
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
    finish({})
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('does not turn any other refusal into a rectification, and does not retry a 403', async () => {
    mockVoid.mockRejectedValueOnce(new ApiError(403, 'permission_denied', 'no'))
    renderDialog()
    fillReason()
    submit()
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    expect(screen.queryByLabelText('rectify.reason.label')).toBeNull()
    expect(mockVoid).toHaveBeenCalledTimes(1)
  })
})
