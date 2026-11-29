/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import {
  EXCLUDED_SUBJECT_VOID_REASONS,
  ExcludedSubjectConflicts,
  ExcludedSubjectVoidReasons,
  PurchaseRectificationReasons
} from '@platform/core/domain'

import { toast } from '../../lib/toast'

import { ExcludedSubjectVoidDialog } from './excluded-subject-void-dialog'

const mockVoid = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  voidExcludedSubjectPurchase: (...args: unknown[]): unknown => mockVoid(...args)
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

const exportedRefusal = (): ApiError =>
  new ApiError(409, 'resource_conflict', 'conflict', null, {
    conflict: ExcludedSubjectConflicts.RECORD_EXPORTED,
    months: ['2027-02', '2027-01']
  })
const conflict = (code: string): ApiError =>
  new ApiError(409, 'resource_conflict', 'conflict', null, { conflict: code })

function renderDialog(
  onOpenChange: (open: boolean) => void = () => undefined
): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const tree = (open: boolean): React.ReactElement => (
    <QueryClientProvider client={client}>
      <ExcludedSubjectVoidDialog
        purchaseId="p1"
        day="20 Nov"
        open={open}
        onVoidedFocus={() => undefined}
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>
  )
  const result = render(tree(true))
  const rerender = result.rerender
  return Object.assign(result, { rerender: (open: unknown) => rerender(tree(open === true)) })
}

const choose = (reason: string): void => {
  fireEvent.change(screen.getByLabelText('void.reason.label'), { target: { value: reason } })
}
const submit = (name = 'void.submit'): void => {
  fireEvent.click(screen.getByRole('button', { name }))
}
const sentInput = (call: number): unknown => mockVoid.mock.calls[call]?.[3]

beforeEach(() => {
  jest.clearAllMocks()
})

describe('the dialog that voids a purchase from an excluded subject', () => {
  it('offers the closed list of reasons of the core, all of them, and nothing to type', () => {
    renderDialog()
    const reason = screen.getByLabelText('void.reason.label')
    expect(
      Array.from(reason.querySelectorAll('option')).map(option => option.getAttribute('value'))
    ).toEqual(['', ...EXCLUDED_SUBJECT_VOID_REASONS])
    expect(EXCLUDED_SUBJECT_VOID_REASONS).toContain(ExcludedSubjectVoidReasons.OPERATION_RESCINDED)
    expect(screen.queryByRole('textbox')).toBeNull()
    // It says the void is final and that capturing again takes a new send
    expect(screen.getByText('void.effect.final')).toBeTruthy()
    expect(screen.getByText('void.effect.newKey')).toBeTruthy()
  })

  it('puts the focus on the reason when it opens', () => {
    renderDialog()
    expect(document.activeElement).toBe(screen.getByLabelText('void.reason.label'))
  })

  it('does not send without a reason, says so and keeps the focus on the select', () => {
    renderDialog()
    screen.getByRole('button', { name: 'void.submit' }).focus()
    submit()
    expect(mockVoid).not.toHaveBeenCalled()
    const reason = screen.getByLabelText('void.reason.label')
    expect(reason.getAttribute('aria-invalid')).toBe('true')
    expect(reason.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.activeElement).toBe(reason)
  })

  it('sends only the reason of the list, and closes with a message when the api voids it', async () => {
    mockVoid.mockResolvedValueOnce({ id: 'p1' })
    renderDialog()
    choose(ExcludedSubjectVoidReasons.OPERATION_RESCINDED)
    submit()
    await waitFor(() => expect(mockVoid).toHaveBeenCalledTimes(1))
    expect(mockVoid.mock.calls[0]?.[2]).toBe('p1')
    expect(sentInput(0)).toEqual({ reason: ExcludedSubjectVoidReasons.OPERATION_RESCINDED })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('void.done'))
  })

  it('turns into a rectification when an exported annex held the record, naming the months', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal())
    renderDialog()
    choose(ExcludedSubjectVoidReasons.CORRECTION)
    submit()
    const rectification = await screen.findByLabelText('void.rectify.reason.label')
    expect(document.activeElement).toBe(rectification)
    expect(screen.getByRole('alert').textContent).toContain('2027-01 + 2027-02')
    expect(
      Array.from(rectification.querySelectorAll('option')).map(option =>
        option.getAttribute('value')
      )
    ).toEqual(['', ...Object.values(PurchaseRectificationReasons)])
    expect(screen.getByRole('button', { name: 'void.rectify.submit' })).toBeTruthy()
  })

  it('does not send a rectification without its reason, and the focus goes back to it', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal())
    renderDialog()
    choose(ExcludedSubjectVoidReasons.CORRECTION)
    submit()
    const rectification = await screen.findByLabelText('void.rectify.reason.label')
    screen.getByRole('button', { name: 'void.rectify.submit' }).focus()
    submit('void.rectify.submit')
    expect(mockVoid).toHaveBeenCalledTimes(1)
    expect(rectification.getAttribute('aria-invalid')).toBe('true')
    expect(rectification.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.activeElement).toBe(rectification)
  })

  it('sends the rectification with both reasons, from the closed lists', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal()).mockResolvedValueOnce({ id: 'p1' })
    renderDialog()
    choose(ExcludedSubjectVoidReasons.CORRECTION)
    submit()
    fireEvent.change(await screen.findByLabelText('void.rectify.reason.label'), {
      target: { value: PurchaseRectificationReasons.ACCOUNTANT_INSTRUCTION }
    })
    submit('void.rectify.submit')
    await waitFor(() => expect(mockVoid).toHaveBeenCalledTimes(2))
    expect(sentInput(0)).toEqual({ reason: ExcludedSubjectVoidReasons.CORRECTION })
    expect(sentInput(1)).toEqual({
      reason: ExcludedSubjectVoidReasons.CORRECTION,
      rectification: { reason: PurchaseRectificationReasons.ACCOUNTANT_INSTRUCTION }
    })
  })

  it('says a 403 in its own words and does not try again by itself', async () => {
    mockVoid.mockRejectedValue(new ApiError(403, 'permission_denied', 'no'))
    renderDialog()
    choose(ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR)
    submit()
    expect((await screen.findByText('void.forbidden')).getAttribute('role')).toBe('alert')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(mockVoid).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('void.rectify.reason.label')).toBeNull()
  })

  it('ignores Escape while the request is in flight, and answers it once it ends', async () => {
    let finish: (value: unknown) => void = () => undefined
    mockVoid.mockReturnValue(new Promise(resolve => (finish = resolve)))
    const onOpenChange = jest.fn()
    renderDialog(onOpenChange)
    choose(ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR)
    submit()
    await waitFor(() => expect(mockVoid).toHaveBeenCalled())
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
    finish({})
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('says the 403 of the second send, the rectification, in its own words', async () => {
    mockVoid
      .mockRejectedValueOnce(exportedRefusal())
      .mockRejectedValueOnce(new ApiError(403, 'permission_denied', 'no'))
    renderDialog()
    choose(ExcludedSubjectVoidReasons.CORRECTION)
    submit()
    fireEvent.change(await screen.findByLabelText('void.rectify.reason.label'), {
      target: { value: PurchaseRectificationReasons.ACCOUNTANT_INSTRUCTION }
    })
    submit('void.rectify.submit')
    const alert = await screen.findByText('void.rectify.forbidden')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(screen.queryByText('void.forbidden')).toBeNull()
  })

  it.each([ExcludedSubjectConflicts.RECORD_VOIDED, ExcludedSubjectConflicts.HAS_LIVE_INVOICE])(
    'says the conflict %s with its own text',
    async code => {
      mockVoid.mockRejectedValueOnce(conflict(code))
      renderDialog()
      choose(ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR)
      submit()
      expect((await screen.findByRole('alert')).textContent).toBe(`conflicts.${code}`)
    }
  )

  it('says the generic message of any other failure', async () => {
    mockVoid.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'))
    renderDialog()
    choose(ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR)
    submit()
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
  })

  it('forgets what was chosen when it closes', async () => {
    mockVoid.mockRejectedValueOnce(exportedRefusal())
    const view = renderDialog()
    choose(ExcludedSubjectVoidReasons.CORRECTION)
    submit()
    await screen.findByLabelText('void.rectify.reason.label')
    view.rerender(false)
    view.rerender(true)
    expect(screen.getByLabelText<HTMLSelectElement>('void.reason.label').value).toBe('')
    expect(screen.queryByLabelText('void.rectify.reason.label')).toBeNull()
  })
})
