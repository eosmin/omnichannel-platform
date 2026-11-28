/**
 * @jest-environment jsdom
 */
import { saveAnnexFile } from './save-annex-file'

const bytesOf = (blob: Blob | null): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    if (blob === null) {
      reject(new Error('nothing was saved'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(new Error('unreadable'))
    reader.readAsArrayBuffer(blob)
  })

// The file goes to a loader of the tax authority that expects the bytes the api wrote: none added, none changed
describe('saving the file of an annex', () => {
  const originalCreate = Reflect.get(URL, 'createObjectURL')
  const originalRevoke = Reflect.get(URL, 'revokeObjectURL')
  const create = jest.fn<string, [Blob]>()
  const revoke = jest.fn<void, [string]>()
  let saved: Blob | null = null
  let download = ''

  beforeEach(() => {
    jest.useFakeTimers()
    saved = null
    create.mockReset()
    revoke.mockReset()
    create.mockImplementation(blob => {
      saved = blob
      return 'blob:annex'
    })
    URL.createObjectURL = create
    URL.revokeObjectURL = revoke
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      download = this.download
    })
  })

  afterEach(() => {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('saves the bytes it was given, with no mark of encoding and the line endings as they came', async () => {
    // "A;B" CRLF "é;1" CRLF, as the api writes it (UTF-8, no mark)
    const bytes = new Uint8Array([0x41, 0x3b, 0x42, 0x0d, 0x0a, 0xc3, 0xa9, 0x3b, 0x31, 0x0d, 0x0a])
    saveAnnexFile('anexo-a-2026-10.csv', bytes.buffer)
    const written = await bytesOf(saved)
    expect([...written]).toEqual([...bytes])
    expect(written[0]).not.toBe(0xef)
    expect(download).toBe('anexo-a-2026-10.csv')
  })

  it('adds no byte to a file that begins with text a spreadsheet would mistake', () => {
    const bytes = new Uint8Array([0x30, 0x31, 0x3b])
    saveAnnexFile('f.csv', bytes.buffer)
    expect(saved).not.toBeNull()
    expect((saved as unknown as Blob).size).toBe(3)
  })

  it('revokes the address a moment after the click, and leaves no link in the page', () => {
    saveAnnexFile('f.csv', new Uint8Array([0x41]).buffer)
    expect(document.querySelector('a[download]')).toBeNull()
    expect(revoke).not.toHaveBeenCalled()
    jest.runAllTimers()
    expect(revoke).toHaveBeenCalledWith('blob:annex')
  })
})
