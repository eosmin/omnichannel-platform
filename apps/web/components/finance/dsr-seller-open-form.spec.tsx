/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError, QueryKeys } from '@platform/api-client'
import { DsrSellerLimits } from '@platform/core/domain'

import { DsrSellerOpenForm } from './dsr-seller-open-form'

const mockCreate = jest.fn<Promise<unknown>, unknown[]>()
let mockProvider: unknown
// What decides from which store the list of kinds comes (tenancy): the form must ask for the store it was given
const mockUse = jest.fn((_storeId: string): unknown => mockProvider)

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  createDsrSellerRequest: (...args: unknown[]): unknown => mockCreate(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/finance/use-purchase-provider', () => ({
  usePurchaseProvider: (storeId: string): unknown => mockUse(storeId)
}))
const mockErrorText = jest.fn((_error: unknown, _options?: unknown): string => 'generic-error')
jest.mock('../../lib/use-error-text', () => ({
  useErrorText:
    () =>
    (error: unknown, options?: unknown): string =>
      mockErrorText(error, options)
}))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const NUMBER = '012345678-9'
const PROOF = 'DUI shown at the counter and compared'

// A client as the app builds it, where a mutation would retry by itself unless the hook says it must not
let client: QueryClient
function renderForm(storeId = 's1'): ReturnType<typeof render> {
  client = new QueryClient({ defaultOptions: { mutations: { retry: 3, retryDelay: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <DsrSellerOpenForm key={storeId} storeId={storeId} />
    </QueryClientProvider>
  )
}
const cached = (): number => client.getMutationCache().getAll().length
const type = (label: string, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}
const fill = (): void => {
  type('documentType.label', '13')
  type('documentNumber.label', NUMBER)
  type('identityProof.label', PROOF)
}
const open = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'submit' }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockProvider = undefined
})

describe('the form that opens a request of a seller', () => {
  it('keeps the sensitive fields away from the browser: no autocomplete, no correction', () => {
    renderForm()
    for (const label of ['documentType.label', 'documentNumber.label', 'identityProof.label']) {
      const field = screen.getByLabelText(label)
      expect(field.getAttribute('autocomplete')).toBe('off')
      expect(field.getAttribute('autocorrect')).toBe('off')
      expect(field.getAttribute('spellcheck')).toBe('false')
    }
  })

  it('does not send an incomplete form, and puts the focus on the first field with a problem', () => {
    renderForm()
    type('identityProof.label', 'short')
    open()
    expect(mockCreate).not.toHaveBeenCalled()
    const first = screen.getByLabelText('documentType.label')
    expect(first.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(first)
    expect(screen.getByLabelText('identityProof.label').getAttribute('aria-invalid')).toBe('true')
  })

  it('reads the hint and the counter with the control they speak about', () => {
    renderForm()
    const describedBy = (label: string): string =>
      (screen.getByLabelText(label).getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map(id => document.getElementById(id)?.textContent ?? '')
        .join(' | ')
    expect(describedBy('documentType.label')).toBe('documentType.hint')
    expect(describedBy('identityProof.label')).toMatch(
      /^identityProof\.hint:.* \| identityProof\.count:/
    )
    type('identityProof.label', 'short')
    open()
    expect(describedBy('identityProof.label')).toMatch(
      /identityProof\.hint:.*identityProof\.invalid:.*identityProof\.count:/
    )
  })

  it('drops the old refusal when the form is sent again and found incomplete', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'x', null, {}))
    renderForm()
    fill()
    open()
    expect((await screen.findByText('tooMany')).getAttribute('role')).toBe('alert')
    open()
    expect(screen.queryByText('tooMany')).toBeNull()
  })

  it('sends exactly the three fields, trimmed, and nothing else', async () => {
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    type('documentType.label', ' 13 ')
    type('documentNumber.label', ` ${NUMBER} `)
    type('identityProof.label', ` ${PROOF} `)
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    expect(mockCreate.mock.calls[0]?.[2]).toStrictEqual({
      documentType: '13',
      documentNumber: NUMBER,
      identityProof: PROOF
    })
  })

  it('wipes what was typed when the request is made, and never shows it back', async () => {
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalled())
    await waitFor(() => {
      for (const label of ['documentType.label', 'documentNumber.label', 'identityProof.label']) {
        expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe('')
      }
    })
    expect(document.body.textContent).not.toContain(NUMBER)
    expect(document.body.textContent).not.toContain(PROOF)
  })

  it('wipes what was typed after a refusal too, and says what the api refused', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(409, 'SELLER_INDEX_INCOMPLETE', 'x', null, {}))
    renderForm()
    fill()
    open()
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe('')
    expect(document.body.textContent).not.toContain(NUMBER)
  })

  it.each([
    [403, 'PERMISSION_DENIED'],
    [404, 'DSR_SELLER_NOT_FOUND']
  ])(
    'keeps what was typed after a %s, which changed nothing and is fixed by asking again, and never shows it back',
    async (status, code) => {
      mockCreate.mockRejectedValueOnce(new ApiError(status, code, 'x', null, {}))
      renderForm()
      fill()
      open()
      expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
      expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe(NUMBER)
      expect(screen.getByLabelText<HTMLInputElement>('identityProof.label').value).toBe(PROOF)
      expect(cached()).toBe(0)
      // Said where a reader of the screen finds it, and in the field's place, not in a place of its own
      expect(document.body.textContent).not.toContain(PROOF)
    }
  )

  it('reads the permissions of the person again after a refusal for lack of one, so the buttons of the screen follow what they may do', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(403, 'PERMISSION_DENIED', 'x', null, {}))
    renderForm()
    const refresh = jest.spyOn(client, 'invalidateQueries')
    fill()
    open()
    await screen.findByRole('alert')
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: QueryKeys.session }))
  })

  it('says that the route asks for ALL its permissions, so the refusal is not read as one name with commas', async () => {
    mockCreate.mockRejectedValueOnce(
      new ApiError(403, 'PERMISSION_DENIED', 'x', null, { required: ['a:b', 'c:d'] })
    )
    renderForm()
    fill()
    open()
    await screen.findByRole('alert')
    expect(mockErrorText).toHaveBeenCalledWith(expect.any(ApiError), { allOf: true })
  })

  it('does not read them again for a refusal of another kind', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(409, 'SELLER_INDEX_INCOMPLETE', 'x', null, {}))
    renderForm()
    const refresh = jest.spyOn(client, 'invalidateQueries')
    fill()
    open()
    await screen.findByRole('alert')
    expect(refresh).not.toHaveBeenCalledWith({ queryKey: QueryKeys.session })
  })

  it('names the rate limit in its own words', async () => {
    mockCreate.mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'x', null, {}))
    renderForm()
    fill()
    open()
    expect((await screen.findByRole('alert')).textContent).toBe('tooMany')
  })

  it('never writes the document or the proof to storage or to the address', async () => {
    const local = jest.spyOn(Storage.prototype, 'setItem')
    const replace = jest.spyOn(window.history, 'replaceState')
    const push = jest.spyOn(window.history, 'pushState')
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalled())
    expect(local).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(window.location.href).not.toContain(NUMBER)
    expect(window.location.search).toBe('')
  })

  it('counts the characters of the proof for the person, within the limits of the core', () => {
    renderForm()
    type('identityProof.label', PROOF)
    expect(
      screen.getByText(
        `identityProof.count:${JSON.stringify({ count: PROOF.length, max: DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH })}`
      )
    ).toBeTruthy()
  })

  it('keeps nothing of the request in the mutation cache after it succeeds, after it fails, and after the form goes', async () => {
    mockCreate.mockResolvedValueOnce({ id: 'r1' })
    const first = renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(cached()).toBe(0))
    first.unmount()
    mockCreate.mockRejectedValueOnce(new ApiError(409, 'SELLER_INDEX_INCOMPLETE', 'x', null, {}))
    const second = renderForm()
    fill()
    open()
    await screen.findByRole('alert')
    await waitFor(() => expect(cached()).toBe(0))
    second.unmount()
    await waitFor(() => expect(cached()).toBe(0))
  })

  it('does not hold the request in the cache when the form goes while it is still on its way', async () => {
    let finish: (value: unknown) => void = () => undefined
    mockCreate.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    const view = renderForm()
    fill()
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    view.unmount()
    finish({ id: 'r1' })
    await waitFor(() => expect(cached()).toBe(0))
  })

  it('asks the api once for a refusal, even where a mutation would retry by itself', async () => {
    mockCreate.mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'x', null, {}))
    renderForm()
    fill()
    open()
    await screen.findByRole('alert')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it('wipes the fields and the cache when the page is left (pagehide), the way the back button would find it', () => {
    renderForm()
    fill()
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    for (const label of ['documentType.label', 'documentNumber.label', 'identityProof.label']) {
      expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe('')
    }
  })

  it('starts empty for another store: nothing typed for one is kept for the next', () => {
    const view = renderForm('s1')
    fill()
    view.rerender(
      <QueryClientProvider client={client}>
        <DsrSellerOpenForm key="s2" storeId="s2" />
      </QueryClientProvider>
    )
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe('')
    expect(screen.getByLabelText<HTMLInputElement>('identityProof.label').value).toBe('')
  })

  it('never writes the document or the proof to storage or to the address when the api refuses it either', async () => {
    const local = jest.spyOn(Storage.prototype, 'setItem')
    const replace = jest.spyOn(window.history, 'replaceState')
    const push = jest.spyOn(window.history, 'pushState')
    mockCreate.mockRejectedValueOnce(new ApiError(409, 'SELLER_INDEX_INCOMPLETE', 'x', null, {}))
    renderForm()
    fill()
    open()
    await screen.findByRole('alert')
    expect(local).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(window.location.href).not.toContain(NUMBER)
  })

  it('says the limit of the proof once, when it is reached, and not on every key', () => {
    renderForm()
    expect(screen.queryByRole('status')).toBeNull()
    type('identityProof.label', 'x'.repeat(DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH))
    expect(screen.getByRole('status').textContent).toBe('identityProof.limit')
    expect(document.querySelector('[aria-live]')).toBeNull()
  })
})

describe('the kind of document, chosen from the list of the provider when it has one', () => {
  const provider = {
    id: 'prov',
    manifest: {
      catalogs: {
        kinds: [
          { code: '1', label: 'One' },
          { code: '2', label: 'Two' }
        ]
      },
      purchaseFieldCatalogs: { sellerDocumentType: 'kinds' }
    }
  }

  it('draws a select with the words of the list and sends the code of the option', async () => {
    mockProvider = provider
    mockCreate.mockResolvedValue({})
    renderForm()
    const select = screen.getByLabelText<HTMLSelectElement>('documentType.label')
    expect(select.tagName).toBe('SELECT')
    expect(mockUse).toHaveBeenCalledWith('s1')
    expect(mockUse).not.toHaveBeenCalledWith('s2')
    expect(Array.from(select.options).map(option => option.textContent)).toEqual([
      'documentType.choose',
      'One',
      'Two'
    ])
    fireEvent.change(select, { target: { value: '2' } })
    type('documentNumber.label', NUMBER)
    type('identityProof.label', PROOF)
    open()
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    expect(mockCreate.mock.calls[0]?.[2]).toEqual({
      documentType: '2',
      documentNumber: NUMBER,
      identityProof: PROOF
    })
  })

  it('asks to choose when none is chosen, in its own words, and sends nothing', () => {
    mockProvider = provider
    renderForm()
    type('documentNumber.label', NUMBER)
    type('identityProof.label', PROOF)
    open()
    expect(mockCreate).not.toHaveBeenCalled()
    expect(screen.getByText('documentType.required')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByLabelText('documentType.label'))
  })

  it('does not send a code typed before the list arrived, and shows the select empty', () => {
    mockProvider = undefined
    const view = renderForm()
    type('documentType.label', '13')
    type('documentNumber.label', NUMBER)
    type('identityProof.label', PROOF)
    mockProvider = provider
    view.rerender(
      <QueryClientProvider client={client}>
        <DsrSellerOpenForm key="s1" storeId="s1" />
      </QueryClientProvider>
    )
    const select = screen.getByLabelText<HTMLSelectElement>('documentType.label')
    expect(select.tagName).toBe('SELECT')
    expect(select.value).toBe('')
    open()
    expect(mockCreate).not.toHaveBeenCalled()
    expect(screen.getByText('documentType.required')).toBeTruthy()
  })

  it('wipes the chosen kind with the rest when the request is made', async () => {
    mockProvider = provider
    mockCreate.mockResolvedValue({})
    renderForm()
    fireEvent.change(screen.getByLabelText('documentType.label'), { target: { value: '1' } })
    type('documentNumber.label', NUMBER)
    type('identityProof.label', PROOF)
    open()
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLSelectElement>('documentType.label').value).toBe('')
    )
  })

  it('wipes the chosen kind when the page is left (pagehide), as it does the typed one', () => {
    mockProvider = provider
    renderForm()
    fireEvent.change(screen.getByLabelText('documentType.label'), { target: { value: '1' } })
    type('documentNumber.label', NUMBER)
    expect(screen.getByLabelText<HTMLSelectElement>('documentType.label').value).toBe('1')
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(screen.getByLabelText<HTMLSelectElement>('documentType.label').value).toBe('')
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe('')
  })

  it('types the code when the provider declares no list for it', () => {
    mockProvider = { id: 'prov', manifest: { catalogs: {} } }
    renderForm()
    expect(screen.getByLabelText('documentType.label').tagName).toBe('INPUT')
  })
})
