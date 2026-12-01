/**
 * @jest-environment jsdom
 */
import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import { DsrSellerDecisionReasons } from '@platform/core/domain'

import { DsrSellerDecisions, type DsrSellerDecisionKind } from '../../lib/finance/use-dsr-seller'
import { createQueryClient } from '../../lib/query-client'

import { DsrSellerDecisionDialog } from './dsr-seller-decision-dialog'

const mockApprove = jest.fn<Promise<unknown>, unknown[]>()
const mockReject = jest.fn<Promise<unknown>, unknown[]>()
const mockClose = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  approveDsrSellerRequest: (...args: unknown[]): unknown => mockApprove(...args),
  rejectDsrSellerRequest: (...args: unknown[]): unknown => mockReject(...args),
  closeDsrSellerRequest: (...args: unknown[]): unknown => mockClose(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn() } }))
const mockErrorText = jest.fn((_error: unknown, _options?: unknown): string => 'refused')
jest.mock('../../lib/use-error-text', () => ({
  useErrorText:
    () =>
    (error: unknown, options?: unknown): string =>
      mockErrorText(error, options)
}))
jest.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key
}))

function renderDialog(kind: DsrSellerDecisionKind): void {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <DsrSellerDecisionDialog
        storeId="s1"
        requestId="r1"
        kind={kind}
        day="20 Nov"
        onOpenChange={() => undefined}
      />
    </QueryClientProvider>
  )
}
const offered = (): string[] =>
  Array.from(screen.getByRole<HTMLSelectElement>('combobox').options)
    .map(option => option.value)
    .filter(value => value !== '')

beforeEach(() => {
  jest.clearAllMocks()
  mockApprove.mockResolvedValue({})
  mockReject.mockResolvedValue({})
  mockClose.mockResolvedValue({})
})

describe('the reasons a decision on the request of a seller offers (reason x action)', () => {
  it('offers only "identity verified" to approve', () => {
    renderDialog(DsrSellerDecisions.APPROVE)
    expect(offered()).toEqual([DsrSellerDecisionReasons.IDENTITY_VERIFIED])
  })

  it('offers every reason but "identity verified" to reject', () => {
    renderDialog(DsrSellerDecisions.REJECT)
    const reasons = offered()
    expect(reasons).not.toContain(DsrSellerDecisionReasons.IDENTITY_VERIFIED)
    expect(reasons).toHaveLength(Object.values(DsrSellerDecisionReasons).length - 1)
  })

  it('offers every reason to close', () => {
    renderDialog(DsrSellerDecisions.CLOSE)
    expect(offered()).toHaveLength(Object.values(DsrSellerDecisionReasons).length)
  })

  it('sends "identity verified" with the box ticked when approving', async () => {
    renderDialog(DsrSellerDecisions.APPROVE)
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: DsrSellerDecisionReasons.IDENTITY_VERIFIED }
    })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    await waitFor(() => expect(mockApprove).toHaveBeenCalledTimes(1))
    expect(mockApprove.mock.calls[0]?.[3]).toEqual({
      confirm: true,
      reason: DsrSellerDecisionReasons.IDENTITY_VERIFIED
    })
  })

  it('sends nothing while no reason is chosen', () => {
    renderDialog(DsrSellerDecisions.REJECT)
    fireEvent.click(screen.getByRole('button', { name: 'reject.submit' }))
    expect(mockReject).not.toHaveBeenCalled()
  })

  it('says that ALL the permissions are needed when the api refuses for lack of them', async () => {
    mockApprove.mockRejectedValue(
      new ApiError(403, 'PERMISSION_DENIED', 'x', null, { required: ['a:b', 'c:d'] })
    )
    renderDialog(DsrSellerDecisions.APPROVE)
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: DsrSellerDecisionReasons.IDENTITY_VERIFIED }
    })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'approve.submit' }))
    await waitFor(() =>
      expect(mockErrorText).toHaveBeenCalledWith(expect.any(ApiError), { allOf: true })
    )
  })
})
