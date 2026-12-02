/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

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

// The client of the page being drawn: the specs read it to know when every query has answered
let pageClient = new QueryClient()

function renderPageView(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  pageClient = client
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
  mockCreate.mockResolvedValue({ ...row, warnings: [] })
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
    fireEvent.click(await screen.findByRole('button', { name: /^voidActionLabel/ }))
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
    expect(screen.queryByRole('button', { name: /^voidActionLabel/ })).toBeNull()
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

  // Nine fields with a problem must not be nine announcements at once: the summary speaks, each field is read with its own
  it('announces an empty form once, and keeps each problem joined to its field', () => {
    renderPage()
    save()
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual([
      expect.stringContaining('form.fixProblems')
    ])
    const name = screen.getByLabelText('fields.sellerName')
    const id = name.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(id.split(' ').at(-1) ?? '')?.textContent).toContain('problems.')
  })

  it('keeps the focus in the form after a record is saved', async () => {
    renderPage()
    fillValid()
    save()
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('fields.sellerName').value).toBe('')
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'form.save' }))
    )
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

describe('what a saved record says about itself', () => {
  const NOTICE = 'no_issuer_to_check'

  it('says apart that nothing checked the record when the answer carries the warning', async () => {
    mockCreate.mockResolvedValue({ ...row, warnings: ['no_issuer_to_check'] })
    renderPage()
    fillValid()
    save()
    expect((await screen.findByTestId('xs-warnings')).textContent).toContain(NOTICE)
    expect(screen.getByTestId('xs-warnings').getAttribute('role')).toBe('status')
  })

  it('takes it away as soon as the form is edited again', async () => {
    mockCreate.mockResolvedValue({ ...row, warnings: ['no_issuer_to_check'] })
    renderPage()
    fillValid()
    save()
    await screen.findByTestId('xs-warnings')
    type('sellerName', 'Another Seller')
    expect(screen.queryByTestId('xs-warnings')).toBeNull()
  })

  it('shows nothing when the answer carries no warning', async () => {
    renderPage()
    fillValid()
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mockFetchPage.mock.calls.length).toBeGreaterThan(1))
    expect(screen.queryByTestId('xs-warnings')).toBeNull()
  })

  it('takes the warning of a record away when the next one is saved without it', async () => {
    mockCreate.mockResolvedValueOnce({ ...row, warnings: ['no_issuer_to_check'] })
    renderPage()
    fillValid()
    save()
    await screen.findByTestId('xs-warnings')
    mockCreate.mockResolvedValueOnce({ ...row, warnings: [] })
    fillValid()
    save()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('xs-warnings')).toBeNull())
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
    await waitFor(() => expect(pageClient.isFetching()).toBe(0))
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

  it('wires each of the five fields to its own list, whatever the order the provider declares them in', async () => {
    fiscalReader()
    const list = (prefix: string): { code: string; label: string }[] => [
      { code: `${prefix}1`, label: `${prefix} one` },
      { code: `${prefix}2`, label: `${prefix} two` }
    ]
    mockProviders.mockResolvedValue([
      {
        id: 'prov',
        manifest: {
          catalogs: {
            docs: list('d'),
            operations: list('o'),
            classes: list('c'),
            sectors: list('s'),
            costs: list('k')
          },
          purchaseFieldCatalogs: {
            costType: 'costs',
            sector: 'sectors',
            expenseClass: 'classes',
            operationType: 'operations',
            sellerDocumentType: 'docs'
          }
        }
      }
    ])
    renderPage()
    const optionsOf = async (name: string): Promise<string[]> =>
      Array.from(
        (await screen.findByRole<HTMLSelectElement>('combobox', { name: `fields.${name}` })).options
      )
        .map(option => option.value)
        .filter(value => value !== '')
    expect(await optionsOf('sellerDocumentType')).toEqual(['d1', 'd2'])
    expect(await optionsOf('operationType')).toEqual(['o1', 'o2'])
    expect(await optionsOf('expenseClass')).toEqual(['c1', 'c2'])
    expect(await optionsOf('sector')).toEqual(['s1', 's2'])
    expect(await optionsOf('costType')).toEqual(['k1', 'k2'])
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

  it('keeps every field typed when the store has no issuer yet, the issuer is not found, or it has no provider', async () => {
    fiscalReader()
    mockProviders.mockResolvedValue([declared])
    for (const answer of [
      { resolve: null },
      { reject: new ApiError(404, 'resource_not_found', 'none') },
      { resolve: {} }
    ]) {
      if ('reject' in answer) mockIssuer.mockRejectedValue(answer.reject)
      else mockIssuer.mockResolvedValue(answer.resolve)
      const view = renderPageView()
      await settled()
      expectAllTyped()
      view.unmount()
      jest.clearAllMocks()
      mockFetchPage.mockResolvedValue({ data: [row], nextCursor: null, hasMore: false })
      mockProviders.mockResolvedValue([declared])
    }
  })
})
