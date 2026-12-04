/**
 * @jest-environment jsdom
 */
import { saveTicketFile } from './save-ticket-file'

describe('saveTicketFile', () => {
  const originalCreate = Reflect.get(URL, 'createObjectURL')
  const originalRevoke = Reflect.get(URL, 'revokeObjectURL')

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    Reflect.set(URL, 'createObjectURL', originalCreate)
    Reflect.set(URL, 'revokeObjectURL', originalRevoke)
  })

  it('downloads the bytes the api made, and drops their address a moment later', async () => {
    jest.useFakeTimers()
    let made: Blob | undefined
    const revoke = jest.fn()
    Reflect.set(URL, 'createObjectURL', (blob: Blob) => {
      made = blob
      return 'blob:tickets'
    })
    Reflect.set(URL, 'revokeObjectURL', revoke)
    const clicked: string[] = []
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicked.push(`${this.download} ${this.href}`)
    })
    const bytes = [0x25, 0x50, 0x44, 0x46, 0x00, 0xff]

    saveTicketFile('tickets.pdf', Buffer.from(bytes).toString('base64'))

    expect(clicked).toEqual(['tickets.pdf blob:tickets'])
    expect(made?.type).toBe('application/pdf')
    const read = await new Promise<number[]>(resolve => {
      const reader = new FileReader()
      reader.onload = () => resolve([...new Uint8Array(reader.result as ArrayBuffer)])
      reader.readAsArrayBuffer(made ?? new Blob())
    })
    expect(read).toEqual(bytes)
    expect(document.querySelector('a')).toBeNull()
    expect(revoke).not.toHaveBeenCalled()
    jest.runAllTimers()
    expect(revoke).toHaveBeenCalledWith('blob:tickets')
  })
})
