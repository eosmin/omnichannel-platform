/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import { ApiError } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'
import { ExcludedSubjectConflicts, ExcludedSubjectProblems } from '@platform/core/domain'

import { ExcludedSubjectPage } from './excluded-subject-page'

const mockCreate = jest.fn<Promise<unknown>, unknown[]>()
const mockFetchPage = jest.fn<Promise<unknown>, unknown[]>()
const mockIssuer = jest.fn<Promise<unknown>, unknown[]>()
const mockProviders = jest.fn<Promise<unknown>, unknown[]>()
let permissions: string[] = []

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  createExcludedSubjectPurchase: (...args: unknown[]): unknown => mockCreate(...args),
  fetchExcludedSubjectPurchasePage: (...args: unknown[]): unknown => mockFetchPage(...args),
  fetchFiscalIssuer: (...args: unknown[]): unknown => mockIssuer(...args),
  fetchFiscalProviders: (...args: unknown[]): unknown => mockProviders(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../components/providers/store-context', () => ({
  useStore: () => ({ storeId: 's1', can: (permission: string) => permissions.includes(permission) })
}))
jest.mock('../../components/settings/states', () => ({
  PermissionDenied: () => <p data-testid="denied">denied</p>,
  LoadFailed: () => <p>load-failed</p>,
  PageLoading: () => <p>loading</p>
}))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useLocale: () => 'en',
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString().slice(0, 10) }),
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const row = {
  id: 'p1',
  purchasedOn: '2026-11-20',
  seller: { documentType: '13', nameMasked: 'J*** P***', documentMasked: '*****6789' },
  documentSeries: null,
  generationCode: null,
  amountCents: 10000,
  vatWithheldCents: 0,
  incomeTaxWithheldCents: 1000,
  operationType: '1',
  expenseClass: '2',
  sector: '3',
  costType: '4',
  createdAt: '2026-11-20T10:00:00.000Z',
  void: null,
  lines: [{ lineNo: 1, description: 'work', kind: 'service', amountCents: 10000 }]
}

function renderPageView(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  return render(
    <QueryClientProvider client={client}>
      <ExcludedSubjectPage />
    </QueryClientProvider>
  )
}

function renderPage(): void {
  renderPageView()
}

const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(`fields.${label}`), { target: { value } })
}

function fillValid(): void {
  type('sellerDocumentType', '13')
  type('sellerDocumentNumber', '123456789')
  type('sellerName', 'Juan Perez')
  type('operationType', '1')
  type('expenseClass', '2')
  type('sector', '3')
  type('costType', '4')
  fireEvent.change(screen.getByLabelText('lines.description'), { target: { value: 'Work' } })
  fireEvent.change(screen.getByLabelText('lines.amount'), { target: { value: '100.00' } })
}

const save = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'form.save' }))
}

beforeEach(() => {
  jest.clearAllMocks()
  permissions = [ClientPermissions.FINANCE_MANAGE_PURCHASES]
  mockFetchPage.mockResolvedValue({ data: [row], nextCursor: null, hasMore: false })
  mockCreate.mockResolvedValue(row)
  mockIssuer.mockResolvedValue({ providerId: 'prov' })
  mockProviders.mockResolvedValue([])
})

describe('voiding from the list', () => {
  const voided = {
    ...row,
    id: 'p2',
    void: { reason: 'correction', voidedAt: '2026-11-21T10:00:00.000Z' }
  }

  it('offers to void a live record and opens the dialog without the seller in it', async () => {
    mockFetchPage.mockResolvedValue({
      data: [{ ...row, void: null }],
      nextCursor: null,
      hasMore: false
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'voidAction' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('void.reason.label')).toBeTruthy()
    expect(dialog.textContent).not.toContain('J*** P***')
    expect(dialog.textContent).not.toContain('*****6789')
  })

  it('marks a voided record with words, with no button and no change to the seller shown', async () => {
    mockFetchPage.mockResolvedValue({ data: [voided], nextCursor: null, hasMore: false })
    renderPage()
    const mark = await screen.findByTestId('xs-purchase-voided')
    expect(mark.textContent).toContain('voided')
    expect(mark.textContent).toContain('reasons.correction')
    expect(screen.queryByRole('button', { name: 'voidAction' })).toBeNull()
  })
})

describe('the purchases from an excluded subject page', () => {
  it('says no access without the permission and asks the api for nothing', () => {
    permissions = []
    renderPage()
    expect(screen.getByTestId('denied')).toBeTruthy()
    expect(mockFetchPage).not.toHaveBeenCalled()
  })

  it('lists the sellers masked, as the api returns them', async () => {
    renderPage()
    const rows = await screen.findAllByTestId('xs-purchase-row')
    expect(within(rows[0] as HTMLElement).getByText('J*** P***')).toBeTruthy()
    expect(rows[0]?.textContent).toContain('*****6789')
  })

  it('keeps the personal fields away from the browser memory', () => {
    renderPage()
    for (const label of ['sellerDocumentNumber', 'sellerName']) {
      const input = screen.getByLabelText(`fields.${label}`)
      expect(input.getAttribute('autocomplete')).toBe('off')
      expect(input.getAttribute('spellcheck')).toBe('false')
    }
  })

  it('shows the income tax computed, only on services', () => {
    renderPage()
    fireEvent.change(screen.getByLabelText('lines.amount'), { target: { value: '100.00' } })
    expect(screen.getByTestId('xs-income-tax').textContent).toMatch(/^\D*10\.00$/)
    fireEvent.change(screen.getByLabelText('lines.kind'), { target: { value: 'goods' } })
    expect(screen.getByTestId('xs-income-tax').textContent).toMatch(/^\D*0\.00$/)
  })

  it('does not send a form with problems, says which field and puts the focus on the first', () => {
    renderPage()
    save()
    expect(mockCreate).not.toHaveBeenCalled()
    const name = screen.getByLabelText('fields.sellerDocumentType')
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(name.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.activeElement).toBe(name)
  })

  it('sends the amounts in cents with no income tax, then empties the form', async () => {
    renderPage()
    fillValid()
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    const body = mockCreate.mock.calls[0]?.[2] as Record<string, unknown>
    expect(body['lines']).toEqual([{ description: 'Work', kind: 'service', amountCents: 10000 }])
    expect(JSON.stringify(body)).not.toMatch(/incomeTax/i)
    expect(body['idempotencyKey']).toEqual(expect.any(String))
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('fields.sellerName').value).toBe('')
    )
    expect(screen.getByLabelText<HTMLInputElement>('fields.sellerDocumentNumber').value).toBe('')
  })

  it('reuses the key of an attempt that failed when nothing changed, and takes another after an edit', async () => {
    mockCreate.mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'x'))
    renderPage()
    fillValid()
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    await screen.findByTestId('xs-refusal')
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2))
    const keyOf = (call: number): unknown =>
      (mockCreate.mock.calls[call]?.[2] as Record<string, unknown>)['idempotencyKey']
    expect(keyOf(1)).toBe(keyOf(0))
    await screen.findByTestId('xs-refusal')
    type('sellerName', 'Juan Perez Lopez')
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3))
    expect(keyOf(2)).not.toBe(keyOf(0))
  })

  it('points a refusal of the provider at its field', async () => {
    mockCreate.mockRejectedValue(
      new ApiError(400, 'VALIDATION_INVALID_INPUT', 'x', null, {
        problems: [ExcludedSubjectProblems.SELLER_DOCUMENT_NUMBER_INVALID]
      })
    )
    renderPage()
    fillValid()
    save()
    const field = screen.getByLabelText('fields.sellerDocumentNumber')
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByText('rules.seller_document_number_invalid')).toBeTruthy()
    expect(document.activeElement).toBe(field)
  })

  it('says a conflict of the data in an alert and moves the focus to it', async () => {
    mockCreate.mockRejectedValue(
      new ApiError(409, 'RESOURCE_CONFLICT', 'x', null, {
        conflict: ExcludedSubjectConflicts.GENERATION_CODE_IN_USE
      })
    )
    renderPage()
    fillValid()
    save()
    const alert = await screen.findByTestId('xs-refusal')
    expect(alert.textContent).toBe('conflicts.excluded_subject_generation_code_in_use')
    await waitFor(() => expect(document.activeElement).toBe(alert))
  })

  it('adds and removes concepts with the keyboard controls, keeping at least one', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'lines.add' }))
    expect(screen.getAllByLabelText('lines.description')).toHaveLength(2)
    expect(document.activeElement).toBe(screen.getAllByLabelText('lines.description')[1])
    fireEvent.click(screen.getByRole('button', { name: 'lines.remove:{"n":2}' }))
    expect(screen.getAllByLabelText('lines.description')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'lines.remove:{"n":1}' })).toHaveProperty(
      'disabled',
      true
    )
  })
})

describe('the coded fields chosen from the lists of the provider', () => {
  const declared = {
    id: 'prov',
    manifest: {
      catalogs: {
        kinds: [
          { code: '1', label: 'One' },
          { code: '2', label: 'Two' }
        ],
        classes: [
          { code: '1', label: 'Cost' },
          { code: '2', label: 'Expense' }
        ]
      },
      purchaseFieldCatalogs: { operationType: 'kinds', expenseClass: 'classes' }
    }
  }
  const fiscalReader = (): void => {
    permissions = [ClientPermissions.FINANCE_MANAGE_PURCHASES, ClientPermissions.FISCAL_VIEW]
  }

  // The issuer and the providers were asked and their answers were drawn
  const settled = async (): Promise<void> => {
    await waitFor(() => expect(mockProviders).toHaveBeenCalled())
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
  }

  // The five coded fields are text boxes (the select of the kind of a concept is another field)
  const expectAllTyped = (): void => {
    for (const name of [
      'sellerDocumentType',
      'operationType',
      'expenseClass',
      'sector',
      'costType'
    ]) {
      expect(screen.getByRole('textbox', { name: `fields.${name}` })).toBeTruthy()
      expect(screen.queryByRole('combobox', { name: `fields.${name}` })).toBeNull()
    }
  }

  it('draws a select with the words of the provider for the fields it declares, and types the rest', async () => {
    fiscalReader()
    mockProviders.mockResolvedValue([declared])
    renderPage()
    const operation = await screen.findByRole<HTMLSelectElement>('combobox', {
      name: 'fields.operationType'
    })
    expect(Array.from(operation.options).map(option => option.textContent)).toEqual([
      'choose',
      'One',
      'Two'
    ])
    expect(screen.getByRole('combobox', { name: 'fields.expenseClass' })).toBeTruthy()
    // The fields the provider declares no list for stay typed
    expect(screen.getByRole('textbox', { name: 'fields.sector' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'fields.costType' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'fields.sellerDocumentType' })).toBeTruthy()
  })

  it('keeps a code typed before the list arrived as the option chosen, and does not drop it', async () => {
    fiscalReader()
    let arrive: (value: unknown) => void = () => undefined
    mockProviders.mockReturnValue(new Promise(resolve => (arrive = resolve)))
    renderPage()
    type('operationType', '9')
    arrive([declared])
    const select = await screen.findByRole<HTMLSelectElement>('combobox', {
      name: 'fields.operationType'
    })
    expect(select.value).toBe('9')
    expect(Array.from(select.options).map(option => option.value)).toEqual(['', '9', '1', '2'])
  })

  it('sends the code of the option chosen', async () => {
    fiscalReader()
    mockProviders.mockResolvedValue([declared])
    renderPage()
    await screen.findByRole('combobox', { name: 'fields.operationType' })
    fillValid()
    type('operationType', '2')
    type('expenseClass', '1')
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    const body = mockCreate.mock.calls[0]?.[2] as Record<string, unknown>
    expect(body['operationType']).toBe('2')
    expect(body['expenseClass']).toBe('1')
  })

  it('keeps every field typed, and reads nothing, without the permission to view the fiscal documents', () => {
    mockProviders.mockResolvedValue([declared])
    renderPage()
    expect(screen.queryByRole('combobox', { name: 'fields.operationType' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'fields.operationType' })).toBeTruthy()
    expect(mockIssuer).not.toHaveBeenCalled()
    expect(mockProviders).not.toHaveBeenCalled()
  })

  it('keeps every field typed when the provider declares nothing, names a list it does not have, or cannot be read', async () => {
    fiscalReader()
    for (const answer of [
      [{ id: 'prov', manifest: { catalogs: {} } }],
      [{ id: 'prov', manifest: { catalogs: {}, purchaseFieldCatalogs: { sector: 'missing' } } }],
      [
        {
          id: 'prov',
          manifest: { catalogs: { kinds: [] }, purchaseFieldCatalogs: { sector: 'kinds' } }
        }
      ],
      [
        { id: 'prov', manifest: { catalogs: {}, purchaseFieldCatalogs: { sector: 'constructor' } } }
      ],
      [{ id: 'other', manifest: declared.manifest }]
    ]) {
      mockProviders.mockResolvedValue(answer)
      const view = renderPageView()
      await settled()
      expectAllTyped()
      view.unmount()
      jest.clearAllMocks()
      mockFetchPage.mockResolvedValue({ data: [row], nextCursor: null, hasMore: false })
      mockIssuer.mockResolvedValue({ providerId: 'prov' })
    }
    mockProviders.mockRejectedValue(new Error('down'))
    renderPage()
    await settled()
    expectAllTyped()
  })
})
