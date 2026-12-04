import { PDFDocument } from 'pdf-lib'

import { FiscalTicketBatchLimits } from '@platform/core/domain'

export const TicketAppends = {
  ADDED: 'added',
  // A page wider than a roll of paper: the file is of a sheet
  SHEET: 'sheet',
  UNREADABLE: 'unreadable'
} as const
export type TicketAppend = (typeof TicketAppends)[keyof typeof TicketAppends]

// One file of tickets, built from the pictures already archived: their pages are copied as they are, never drawn again
export class TicketFile {
  private constructor(private readonly output: PDFDocument) {}

  static async start(): Promise<TicketFile> {
    return new TicketFile(await PDFDocument.create())
  }

  // A document is in the file whole or not at all. What is copied into a file travels in its bytes even with no page that shows it, so
  // nothing is copied into this one before it is known to be a ticket and to copy whole (tried on a file that is thrown away).
  async append(bytes: Uint8Array): Promise<TicketAppend> {
    try {
      const source = await PDFDocument.load(bytes, { updateMetadata: false })
      if (source.getPageCount() === 0) return TicketAppends.UNREADABLE
      const widest = Math.max(...source.getPages().map(page => page.getSize().width))
      if (widest > FiscalTicketBatchLimits.MAX_ROLL_WIDTH_PT) return TicketAppends.SHEET
      const trial = await PDFDocument.create()
      await trial.copyPages(source, source.getPageIndices())
      const pages = await this.output.copyPages(source, source.getPageIndices())
      for (const page of pages) this.output.addPage(page)
      return TicketAppends.ADDED
    } catch {
      return TicketAppends.UNREADABLE
    }
  }

  get pageCount(): number {
    return this.output.getPageCount()
  }

  // Null when nothing went in: no blank page is made up to have a file
  async bytes(): Promise<Uint8Array | null> {
    return this.pageCount === 0 ? null : this.output.save({ addDefaultPage: false })
  }
}
