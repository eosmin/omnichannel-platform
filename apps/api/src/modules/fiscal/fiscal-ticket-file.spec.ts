import { PDFDocument } from 'pdf-lib'

import { FiscalTicketBatchLimits } from '@platform/core/domain'

import { TicketAppends, TicketFile } from './fiscal-ticket-file'

// A PDF of pages of the given sizes: the size of each page is what tells, afterwards, which pages went in and in which order
async function pdfOf(...sizes: [number, number][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  for (const size of sizes) doc.addPage(size)
  return doc.save()
}

async function sizesOf(bytes: Uint8Array | null): Promise<[number, number][]> {
  if (bytes === null) throw new Error('no file')
  const doc = await PDFDocument.load(bytes)
  return doc.getPages().map(page => [Math.round(page.getWidth()), Math.round(page.getHeight())])
}

describe('TicketFile', () => {
  it('copies the pages of each ticket, as tall as they are, in the order appended', async () => {
    const file = await TicketFile.start()
    await expect(file.append(await pdfOf([227, 700]))).resolves.toBe(TicketAppends.ADDED)
    await expect(file.append(await pdfOf([227, 400], [227, 90]))).resolves.toBe(TicketAppends.ADDED)

    expect(file.pageCount).toBe(3)
    expect(await sizesOf(await file.bytes())).toEqual([
      [227, 700],
      [227, 400],
      [227, 90]
    ])
  })

  it('takes a page as wide as the widest roll', async () => {
    const file = await TicketFile.start()
    const width = Math.floor(FiscalTicketBatchLimits.MAX_ROLL_WIDTH_PT)
    await expect(file.append(await pdfOf([width, 500]))).resolves.toBe(TicketAppends.ADDED)
  })

  it('leaves out whole a file with a page wider than a roll', async () => {
    const file = await TicketFile.start()
    await expect(file.append(await pdfOf([227, 300], [612, 792]))).resolves.toBe(
      TicketAppends.SHEET
    )
    expect(file.pageCount).toBe(0)
  })

  // A page left out must not travel hidden in the bytes: it holds the data of another receiver
  it('keeps nothing of a file it left out', async () => {
    const roll = await pdfOf([227, 300])
    const objectsAfter = async (...appended: Uint8Array[]): Promise<number> => {
      const file = await TicketFile.start()
      for (const bytes of appended) await file.append(bytes)
      const saved = await file.bytes()
      if (saved === null) throw new Error('no file')
      return (await PDFDocument.load(saved)).context.enumerateIndirectObjects().length
    }

    expect(await objectsAfter(roll, await pdfOf([227, 300], [612, 792]))).toBe(
      await objectsAfter(roll)
    )
  })

  it('answers for bytes that are not a PDF, and keeps what it had', async () => {
    const file = await TicketFile.start()
    await file.append(await pdfOf([227, 300]))
    await expect(file.append(Buffer.from('not a pdf'))).resolves.toBe(TicketAppends.UNREADABLE)
    expect(file.pageCount).toBe(1)
  })

  it('makes no file when nothing went in', async () => {
    const file = await TicketFile.start()
    await expect(file.bytes()).resolves.toBeNull()
  })
})
