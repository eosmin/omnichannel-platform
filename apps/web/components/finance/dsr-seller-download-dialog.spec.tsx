/**
 * @jest-environment jsdom
 */
import { inspect } from 'node:util'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError } from '@platform/api-client'

import { createQueryClient } from '../../lib/query-client'

import { DsrSellerDownloadDialog } from './dsr-seller-download-dialog'

const mockDownload = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  downloadDsrSellerExport: (...args: unknown[]): unknown => mockDownload(...args)
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
const mockErrorText = jest.fn((_error: unknown, _options?: unknown): string => 'generic-error')
jest.mock('../../lib/use-error-text', () => ({
  useErrorText:
    () =>
    (error: unknown, options?: unknown): string =>
      mockErrorText(error, options)
}))
jest.mock('next-intl', () => ({
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString().slice(0, 10) }),
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values === undefined ? key : `${key}:${JSON.stringify(values)}`
}))

const PASSWORD = 'Zx9-secret-password-Qv7'
const URL_OF_FILE = 'https://bucket.example.com/file.zip?sig=abc'
const answer = {
  url: URL_OF_FILE,
  filename: 'export.zip',
  expiresInSeconds: 300,
  fileExpiresAt: '2027-03-01T00:00:00.000Z',
  password: PASSWORD
}

let client = createQueryClient()
function renderDialog(
  onOpenChange: (open: boolean) => void = () => undefined
): ReturnType<typeof render> {
  client = createQueryClient()
  return render(
    <QueryClientProvider client={client}>
      <DsrSellerDownloadDialog
        storeId="s1"
        requestId="r1"
        day="20 Nov"
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>
  )
}
const cached = (): number => client.getMutationCache().getAll().length
const ask = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'submit' }))
}

beforeEach(() => {
  jest.clearAllMocks()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

describe('the dialog that hands over the file of a seller request and its password', () => {
  it('asks for nothing until the person presses the button (each ask is audited)', () => {
    renderDialog()
    expect(mockDownload).not.toHaveBeenCalled()
    expect(screen.queryByTestId('dsr-seller-password')).toBeNull()
  })

  it('shows the link and the password once the api answers, and asks once for a double click', async () => {
    mockDownload.mockResolvedValue(answer)
    renderDialog()
    ask()
    ask()
    expect((await screen.findByTestId<HTMLTextAreaElement>('dsr-seller-password')).value).toBe(
      PASSWORD
    )
    expect(mockDownload).toHaveBeenCalledTimes(1)
    expect(mockDownload.mock.calls[0]?.[1]).toBe('s1')
    expect(mockDownload.mock.calls[0]?.[2]).toBe('r1')
    const link = screen.getByRole('link', { name: 'link' })
    expect(link.getAttribute('href')).toBe(URL_OF_FILE)
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    // The focus follows the button that left: it goes to the link
    expect(document.activeElement).toBe(link)
  })

  // On a narrow phone one line of 32 characters is cut: the box wraps, and the password can be copied whole
  it('shows the whole password in a box that wraps, with a button that copies it', async () => {
    const writeText = jest.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(level =>
      jest.spyOn(console, level)
    )
    mockDownload.mockResolvedValue(answer)
    renderDialog()
    ask()
    const box = await screen.findByTestId('dsr-seller-password')
    // The clipboard is the person's: nothing goes there until they press the button
    expect(writeText).not.toHaveBeenCalled()
    expect(box.tagName).toBe('TEXTAREA')
    expect(box.className).toContain('break-all')
    expect(box.hasAttribute('readonly')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^copy/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PASSWORD))
    expect(await screen.findByRole('button', { name: /^copied/ })).toBeTruthy()
    expect(writeText).toHaveBeenCalledTimes(1)
    // Each argument is read whole, at any depth: `String` hides the fields of an object, and JSON those of an error
    for (const log of logs) {
      const written = log.mock.calls
        .flat()
        .map(argument => inspect(argument, { depth: Infinity, showHidden: true }))
      expect(written.join(' ')).not.toContain(PASSWORD)
      log.mockRestore()
    }
  })

  it('keeps no mutation, and so no password, in the cache after it succeeds', async () => {
    mockDownload.mockResolvedValue(answer)
    renderDialog()
    ask()
    await screen.findByTestId('dsr-seller-password')
    await waitFor(() => expect(cached()).toBe(0))
  })

  it('never writes the password or the link to storage or to the address', async () => {
    const before = window.location.href
    mockDownload.mockResolvedValue(answer)
    renderDialog()
    ask()
    await screen.findByTestId('dsr-seller-password')
    const stored = JSON.stringify([
      Object.entries(window.localStorage),
      Object.entries(window.sessionStorage)
    ])
    expect(stored).not.toContain(PASSWORD)
    expect(stored).not.toContain('bucket.example.com')
    expect(window.location.href).toBe(before)
    // Nor in a name that a reader of the page or the history would take
    expect(document.title).not.toContain(PASSWORD)
    expect(screen.getByTestId('dsr-seller-password').getAttribute('aria-labelledby')).toBe(
      'dsr-seller-password-label'
    )
  })

  it('wipes the password when the page is left (pagehide), the way the back button would find it', async () => {
    mockDownload.mockResolvedValue(answer)
    renderDialog()
    ask()
    await screen.findByTestId('dsr-seller-password')
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(screen.queryByTestId('dsr-seller-password')).toBeNull()
    expect(screen.queryByRole('link', { name: 'link' })).toBeNull()
    expect(cached()).toBe(0)
  })

  // With the api stopped the ask never answers: the person must still be able to leave, and what was asked is cancelled
  it('lets the person leave while the ask is running, with the focus in the dialog and on no button', async () => {
    const onOpenChange = jest.fn()
    mockDownload.mockImplementationOnce(() => new Promise(() => undefined))
    renderDialog(onOpenChange)
    ask()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'submit' }).hasAttribute('disabled')).toBe(true)
    )
    const cancel = screen.getByRole('button', { name: 'cancel' })
    expect(cancel.hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
    expect(document.activeElement?.tagName).toBe('DIV')
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('says nothing of an ask it stopped itself when the page was left, and can ask again', async () => {
    mockDownload.mockImplementationOnce(
      (...args) =>
        new Promise((_resolve, reject) => {
          ;(args[3] as AbortSignal).addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        })
    )
    renderDialog()
    ask()
    await waitFor(() => expect(mockDownload).toHaveBeenCalled())
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    await waitFor(() => expect(cached()).toBe(0))
    expect(screen.queryByRole('alert')).toBeNull()
    mockDownload.mockResolvedValueOnce(answer)
    ask()
    expect(await screen.findByTestId('dsr-seller-password')).toBeTruthy()
  })

  it.each([
    ['the dialog is removed', (unmount: () => void) => unmount()],
    ['the page is left', () => window.dispatchEvent(new Event('pagehide'))]
  ])('cancels a running ask when %s', async (_name, leave) => {
    mockDownload.mockImplementationOnce(() => new Promise(() => undefined))
    const view = renderDialog()
    ask()
    await waitFor(() => expect(mockDownload).toHaveBeenCalled())
    const signal = mockDownload.mock.calls[0]?.[3] as AbortSignal
    expect(signal.aborted).toBe(false)
    act(() => {
      leave(view.unmount)
    })
    expect(signal.aborted).toBe(true)
  })

  it('tells the owner to close when the person says done (the owner removes the dialog)', async () => {
    const onOpenChange = jest.fn()
    mockDownload.mockResolvedValue(answer)
    renderDialog(onOpenChange)
    ask()
    await screen.findByTestId('dsr-seller-password')
    fireEvent.click(screen.getByRole('button', { name: 'done' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('says why when the file is not ready, shows no password and keeps nothing in the cache', async () => {
    mockDownload.mockRejectedValue(
      new ApiError(409, 'dsr_seller_export_not_ready', 'not ready', null, {})
    )
    renderDialog()
    ask()
    expect((await screen.findByRole('alert')).textContent).toBe('generic-error')
    expect(screen.queryByTestId('dsr-seller-password')).toBeNull()
    await waitFor(() => expect(cached()).toBe(0))
    // It never asks again by itself: a retry would sign another link and write another audit entry
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(mockDownload).toHaveBeenCalledTimes(1)
  })

  it('can be asked again after the page was hidden while the ask was still in flight', async () => {
    let release: (value: unknown) => void = () => undefined
    mockDownload.mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
    renderDialog()
    ask()
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    release(answer)
    mockDownload.mockResolvedValueOnce(answer)
    ask()
    await waitFor(() => expect(mockDownload).toHaveBeenCalledTimes(2))
  })

  it('says that ALL the permissions are needed when the api refuses for lack of them', async () => {
    mockDownload.mockRejectedValue(
      new ApiError(403, 'PERMISSION_DENIED', 'x', null, { required: ['a:b', 'c:d'] })
    )
    renderDialog()
    ask()
    await screen.findByRole('alert')
    expect(mockErrorText).toHaveBeenCalledWith(expect.any(ApiError), { allOf: true })
  })
})
