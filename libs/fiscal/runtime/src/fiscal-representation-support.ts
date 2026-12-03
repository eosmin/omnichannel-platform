import { encode } from 'uqr'

// What the pictures of a document share, whatever the paper they are drawn for

// A representation larger than what a document holds is refused before anything is drawn: the worker's time is bounded, and a text that
// was cut would be a wrong legal paper
export class RepresentationTooLargeError extends Error {
  constructor() {
    super('the representation is larger than what is drawn')
    this.name = 'RepresentationTooLargeError'
  }
}

export const FONT_REGULAR = 'Helvetica'
export const FONT_BOLD = 'Helvetica-Bold'
export const INK = '#000000'
export const RULE = '#999999'
export const POINTS_PER_MM = 72 / 25.4
const QR_QUIET_MODULES = 4

// The characters the standard faces draw (Latin-1): any other is shown as a question mark, never as a broken glyph
const NOT_DRAWABLE = /[^\t\n\x20-\x7e\xa0-\xff]/gu

export const drawable = (value: string): string => value.replace(NOT_DRAWABLE, '?')

// The modules of the code of an address, dark ones as true: the picture draws exactly these (level M recovers up to 15 % of it)
export function qrModules(url: string): boolean[][] {
  return encode(url, { ecc: 'M' }).data
}

export function drawQr(
  pdf: PDFKit.PDFDocument,
  url: string,
  x: number,
  y: number,
  size: number
): void {
  const modules = qrModules(url)
  const total = modules.length + QR_QUIET_MODULES * 2
  const cell = size / total
  pdf.rect(x, y, size, size).fill('#ffffff')
  pdf.fillColor(INK)
  modules.forEach((row, r) =>
    row.forEach((dark, c) => {
      if (dark) {
        pdf
          .rect(x + (c + QR_QUIET_MODULES) * cell, y + (r + QR_QUIET_MODULES) * cell, cell, cell)
          .fill(INK)
      }
    })
  )
}

// The file of a document that was just started. `at` is the date written in it (the one of the document, so the same document always gives
// the same file).
export function collect(pdf: PDFKit.PDFDocument): Promise<Buffer> {
  const chunks: Buffer[] = []
  pdf.on('data', (chunk: Buffer) => chunks.push(chunk))
  return new Promise<Buffer>((resolve, reject) => {
    pdf.on('end', () => resolve(Buffer.concat(chunks)))
    pdf.on('error', reject)
  })
}

export const fileInfo = (title: string, at: Date): PDFKit.DocumentInfo => ({
  Title: drawable(title),
  CreationDate: at,
  ModDate: at
})
