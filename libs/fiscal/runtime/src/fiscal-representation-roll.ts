import PDFDocument from 'pdfkit'

import type {
  FiscalRepresentation,
  FiscalRepresentationRow,
  FiscalRepresentationTable
} from '@platform/fiscal/sdk'

import {
  collect,
  drawable,
  drawQr,
  fileInfo,
  FONT_BOLD,
  FONT_REGULAR,
  INK,
  POINTS_PER_MM,
  RepresentationTooLargeError
} from './fiscal-representation-support'

// The picture of a document for a roll of paper (a receipt printer): as wide as the roll, each page as tall as what it holds. It is laid out
// first, as boxes that never overlap, and drawn from that plan. Everything is black: a thermal printer has no other ink.

const MARGIN_PT = 4 * POINTS_PER_MM
const TITLE_PT = 10
const HEADING_PT = 8.5
const TEXT_PT = 7
const NOTICE_PT = 9
const GAP_PT = 2
const BLOCK_GAP_PT = 6
const RULE_PT = 0.5
const LABEL_SHARE = 0.42
const QR_SIZE_PT = 45 * POINTS_PER_MM
// The tallest page a PDF may have (ISO 32000, annex C)
const MAX_PAGE_PT = 14_400
// A roll narrower than the code and its margins would cut the code
const MIN_WIDTH_PT = QR_SIZE_PT + MARGIN_PT * 2

type Align = 'left' | 'center' | 'right'

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type RollElement =
  | (Box & {
      readonly kind: 'text'
      readonly text: string
      readonly bold: boolean
      readonly size: number
      readonly align: Align
    })
  | (Box & { readonly kind: 'rule' })
  | (Box & { readonly kind: 'qr'; readonly url: string })

export interface RollPage {
  readonly width: number
  readonly height: number
  readonly elements: readonly RollElement[]
}

// A piece that stays on one page: its elements are placed from its own top
interface Block {
  readonly gap: number
  readonly height: number
  readonly elements: readonly RollElement[]
}

interface Piece {
  readonly text: string
  readonly x: number
  readonly width: number
  readonly bold?: boolean
  readonly size?: number
  readonly align?: Align
}

// How tall a text is at the width it is given: measured on a document that is never written anywhere
interface RollTextMeter {
  height(piece: Required<Omit<Piece, 'x'>>): number
  // The width of a text set in the regular face on one line
  width(text: string, size: number): number
}

function measuring(width: number): RollTextMeter {
  const meter = new PDFDocument({ size: [width, MAX_PAGE_PT], margin: 0 })
  return {
    height: piece => {
      meter.font(piece.bold ? FONT_BOLD : FONT_REGULAR).fontSize(piece.size)
      return meter.heightOfString(piece.text, { width: piece.width, align: piece.align })
    },
    width: (text, size) => meter.font(FONT_REGULAR).fontSize(size).widthOfString(text)
  }
}

class Planner {
  private readonly measure: RollTextMeter
  readonly content: number

  constructor(readonly width: number) {
    this.content = width - MARGIN_PT * 2
    this.measure = measuring(width)
  }

  // Lines of pieces set side by side: each line is as tall as its tallest piece
  block(
    lines: readonly (readonly Piece[])[],
    options: { gap?: number; rule?: boolean } = {}
  ): Block {
    const elements: RollElement[] = []
    let y = 0
    for (const line of lines) {
      const boxes = line.map(piece => {
        const bold = piece.bold ?? false
        const size = piece.size ?? TEXT_PT
        const text = drawable(piece.text)
        const align = piece.align ?? 'left'
        const height = this.measure.height({ text, bold, size, align, width: piece.width })
        return {
          kind: 'text' as const,
          text,
          bold,
          size,
          align,
          x: MARGIN_PT + piece.x,
          y,
          width: piece.width,
          height
        }
      })
      elements.push(...boxes)
      y += Math.max(...boxes.map(box => box.height)) + GAP_PT
    }
    if (options.rule === true) {
      elements.push({ kind: 'rule', x: MARGIN_PT, y, width: this.content, height: RULE_PT })
      y += RULE_PT + GAP_PT
    }
    return { gap: options.gap ?? 0, height: y, elements }
  }

  centred(text: string, size: number, gap = 0): Block {
    return this.block([[{ text, x: 0, width: this.content, bold: true, size, align: 'center' }]], {
      gap
    })
  }

  heading(text: string): Block {
    return this.block([[{ text, x: 0, width: this.content, bold: true, size: HEADING_PT }]], {
      gap: BLOCK_GAP_PT,
      rule: true
    })
  }

  // A name beside its value; a value with no space that does not fit there (a code, a number of control) goes under the name, across the
  // roll, so that it is not split in the middle
  row(row: FiscalRepresentationRow, align: Align, gap = 0): Block {
    const label = this.content * LABEL_SHARE
    const value = drawable(row.value)
    if (!/\s/u.test(value) && this.measure.width(value, TEXT_PT) > this.content - label) {
      return this.block(
        [
          [{ text: row.label, x: 0, width: this.content, bold: true }],
          [{ text: row.value, x: 0, width: this.content, align }]
        ],
        { gap }
      )
    }
    return this.block(
      [
        [
          { text: row.label, x: 0, width: label - GAP_PT, bold: true },
          { text: row.value, x: label, width: this.content - label, align }
        ]
      ],
      { gap }
    )
  }

  rows(rows: readonly FiscalRepresentationRow[], align: Align = 'left'): Block[] {
    return rows.map((row, index) => this.row(row, align, index === 0 ? BLOCK_GAP_PT : 0))
  }

  // An item as a block of its own: the wide column across the roll, then the others two by two, each with the name of its column
  items(table: FiscalRepresentationTable): Block[] {
    const half = this.content / 2
    return table.rows.map((cells, index) => {
      const named = (column: number): string =>
        `${table.columns[column] ?? ''}: ${cells[column] ?? ''}`
      const others = table.columns.map((_, column) => column).filter(c => c !== table.wideColumn)
      const pairs: Piece[][] = []
      others.forEach((column, at) => {
        const piece = { text: named(column), x: (at % 2) * half, width: half - GAP_PT }
        if (at % 2 === 0) pairs.push([piece])
        else pairs[pairs.length - 1]?.push(piece)
      })
      return this.block(
        [[{ text: named(table.wideColumn), x: 0, width: this.content, bold: true }], ...pairs],
        { gap: index === 0 ? BLOCK_GAP_PT : 0, rule: true }
      )
    })
  }

  code(url: string): Block[] {
    const x = (this.width - QR_SIZE_PT) / 2
    return [
      {
        gap: BLOCK_GAP_PT,
        height: QR_SIZE_PT + GAP_PT,
        elements: [{ kind: 'qr', url, x, y: 0, width: QR_SIZE_PT, height: QR_SIZE_PT }]
      },
      // The address under the code, for a person who has to type it
      this.block([[{ text: url, x: 0, width: this.content, align: 'center' }]])
    ]
  }
}

// Sets the blocks one under another. Another page is started only when the next block would pass the tallest page there is; the notices
// head every page, so no part of a test document can be taken for a real one.
function paginate(width: number, notices: readonly Block[], blocks: readonly Block[]): RollPage[] {
  const pages: RollPage[] = []
  let elements: RollElement[] = []
  let y = MARGIN_PT
  let filled = false
  const headed = notices.reduce((sum, notice) => sum + notice.height, MARGIN_PT * 2)
  const place = (block: Block): void => {
    elements.push(...block.elements.map(element => ({ ...element, y: element.y + y })))
    y += block.height
  }
  const close = (): void => {
    pages.push({ width, height: y + MARGIN_PT, elements })
  }
  notices.forEach(place)
  for (const block of blocks) {
    // A block is never split: one that no page holds is refused, like a text above its limit
    if (headed + block.height > MAX_PAGE_PT) throw new RepresentationTooLargeError()
    if (filled && y + block.gap + block.height + MARGIN_PT > MAX_PAGE_PT) {
      close()
      elements = []
      y = MARGIN_PT
      filled = false
      notices.forEach(place)
    }
    if (filled) y += block.gap
    place(block)
    filled = true
  }
  close()
  return pages
}

export function planRoll(representation: FiscalRepresentation): RollPage[] {
  const width = (representation.roll?.widthMm ?? 0) * POINTS_PER_MM
  if (width < MIN_WIDTH_PT)
    throw new RangeError('the roll is narrower than the code and its margins')
  const planner = new Planner(width)
  const notices = representation.notices.map(notice => planner.centred(notice, NOTICE_PT))
  const blocks: Block[] = [
    planner.centred(representation.title.toUpperCase(), TITLE_PT),
    ...representation.sections.flatMap(section => [
      planner.heading(section.heading),
      ...section.rows.map(row => planner.row(row, 'left'))
    ]),
    ...(representation.table === null ? [] : planner.items(representation.table)),
    ...planner.rows(representation.totals, 'right'),
    ...planner.rows(representation.footnotes),
    ...(representation.qrUrl === null ? [] : planner.code(representation.qrUrl))
  ]
  return paginate(width, notices, blocks)
}

export async function renderRollPdf(
  representation: FiscalRepresentation,
  at: Date
): Promise<Buffer> {
  const pdf = new PDFDocument({
    autoFirstPage: false,
    info: fileInfo(representation.title, at)
  })
  const done = collect(pdf)
  for (const page of planRoll(representation)) {
    pdf.addPage({ size: [page.width, page.height], margin: 0 })
    for (const element of page.elements) {
      if (element.kind === 'text') {
        pdf
          .font(element.bold ? FONT_BOLD : FONT_REGULAR)
          .fontSize(element.size)
          .fillColor(INK)
          .text(element.text, element.x, element.y, { width: element.width, align: element.align })
      } else if (element.kind === 'rule') {
        pdf
          .moveTo(element.x, element.y)
          .lineTo(element.x + element.width, element.y)
          .strokeColor(INK)
          .lineWidth(element.height)
          .stroke()
      } else {
        drawQr(pdf, element.url, element.x, element.y, element.width)
      }
    }
  }
  pdf.end()
  return done
}
