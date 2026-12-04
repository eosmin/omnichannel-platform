import PDFDocument from 'pdfkit'

import type {
  FiscalRepresentation,
  FiscalRepresentationRow,
  FiscalRepresentationSection,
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
const HEADING_PT = 7.5
const TEXT_PT = 7
const NOTICE_PT = 9
const GAP_PT = 1
const BLOCK_GAP_PT = 3
// Between two things side by side, and the room a measured line is given so that it is never wrapped by a rounding
const SPACE_PT = 3
const SLACK_PT = 1
const RULE_PT = 0.5
// A name this short keeps a value of several words beside it
const LABEL_SHARE = 0.42
// The columns of the items that fit across the roll: more go on another line
const CELLS_PER_LINE = 4
const QR_SIZE_PT = 45 * POINTS_PER_MM
// The tallest page a PDF may have (ISO 32000, annex C)
const MAX_PAGE_PT = 14_400
// A roll narrower than the code and its margins would cut the code
const MIN_WIDTH_PT = QR_SIZE_PT + MARGIN_PT * 2

// Where a line may be broken: a space that does not break (U+00A0) holds its two words as one
const BREAK = /[ \t\r\n]+/u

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
  // Said again when this block is the first of a new page: the names of the columns it is read with
  readonly lead?: Block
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
  // The width of a text set on one line
  width(text: string, size: number, bold: boolean): number
}

function measuring(width: number): RollTextMeter {
  const meter = new PDFDocument({ size: [width, MAX_PAGE_PT], margin: 0 })
  return {
    height: piece => {
      meter.font(piece.bold ? FONT_BOLD : FONT_REGULAR).fontSize(piece.size)
      return meter.heightOfString(piece.text, { width: piece.width, align: piece.align })
    },
    width: (text, size, bold) =>
      meter
        .font(bold ? FONT_BOLD : FONT_REGULAR)
        .fontSize(size)
        .widthOfString(text)
  }
}

// One block under another, kept on one page
function joined(top: Block, bottom: Block): Block {
  const down = top.height + bottom.gap
  return {
    gap: top.gap,
    height: down + bottom.height,
    elements: [
      ...top.elements,
      ...bottom.elements.map(element => ({ ...element, y: element.y + down }))
    ]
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

  private measured(text: string, bold: boolean): number {
    return this.measure.width(drawable(text), TEXT_PT, bold) + SLACK_PT
  }

  // A name and its value on one line of the width given, or null when they do not fit there
  private beside(row: FiscalRepresentationRow, x: number, width: number): Piece[] | null {
    const name = `${row.label}:`
    const label = this.measured(name, true)
    if (label + SPACE_PT + this.measured(row.value, false) > width) return null
    return [
      { text: name, x, width: label, bold: true },
      { text: row.value, x: x + label + SPACE_PT, width: width - label - SPACE_PT }
    ]
  }

  // Whether every word of a text fits whole in the width given
  private holds(text: string, bold: boolean, width: number): boolean {
    return text.split(BREAK).every(word => this.measured(word, bold) <= width)
  }

  // A name and its value across the roll. A value of several words wraps beside a short name; anything else that does not fit beside its
  // name goes under it, so that a code is not split in the middle while the roll could hold it whole.
  private across(row: FiscalRepresentationRow): Piece[][] {
    const one = this.beside(row, 0, this.content)
    if (one !== null) return [one]
    const name = `${row.label}:`
    const label = this.measured(name, true)
    const room = this.content - label - SPACE_PT
    if (
      label <= this.content * LABEL_SHARE &&
      BREAK.test(row.value.trim()) &&
      this.holds(row.value.trim(), false, room)
    ) {
      return [
        [
          { text: name, x: 0, width: label, bold: true },
          { text: row.value, x: label + SPACE_PT, width: room }
        ]
      ]
    }
    return [
      [{ text: name, x: 0, width: this.content, bold: true }],
      [{ text: row.value, x: 0, width: this.content }]
    ]
  }

  // Rows one under another, two of them side by side when each fits in half of the roll; in the order they came
  rows(rows: readonly FiscalRepresentationRow[], gap = 0): Block[] {
    const half = (this.content - SPACE_PT) / 2
    const blocks: Block[] = []
    for (let at = 0; at < rows.length; at += 1) {
      const row = rows[at] as FiscalRepresentationRow
      const next = rows[at + 1]
      const left = next === undefined ? null : this.beside(row, 0, half)
      const right = next === undefined ? null : this.beside(next, half + SPACE_PT, half)
      const pair = left !== null && right !== null
      blocks.push(
        this.block(pair ? [[...left, ...right]] : this.across(row), {
          gap: blocks.length === 0 ? gap : 0
        })
      )
      if (pair) at += 1
    }
    return blocks
  }

  // A section whose only row repeats its name (one with nothing to show) is that row, with no heading over it
  sections(sections: readonly FiscalRepresentationSection[]): Block[] {
    const blocks: Block[] = []
    let bare: FiscalRepresentationRow[] = []
    const flush = (): void => {
      blocks.push(...this.rows(bare, BLOCK_GAP_PT))
      bare = []
    }
    for (const section of sections) {
      const [only, ...others] = section.rows
      if (only !== undefined && others.length === 0 && only.label === section.heading) {
        bare.push(only)
        continue
      }
      flush()
      blocks.push(this.heading(section.heading), ...this.rows(section.rows))
    }
    flush()
    return blocks
  }

  // The amounts of the document: each name with its amount at the right edge
  totals(rows: readonly FiscalRepresentationRow[]): Block[] {
    return rows.map((row, index) => {
      const value = this.measured(row.value, false)
      const label = this.content - value - SPACE_PT
      const lines: Piece[][] =
        value > this.content / 2
          ? this.across(row)
          : [
              [
                { text: row.label, x: 0, width: label, bold: true },
                { text: row.value, x: label + SPACE_PT, width: value, align: 'right' }
              ]
            ]
      return this.block(lines, { gap: index === 0 ? BLOCK_GAP_PT : 0 })
    })
  }

  // The items: the names of the columns are said once, over the first; each item is its wide column across the roll and its other values
  // under their names. Fewer columns go on a line of a roll that cannot hold the words of the names; an item with a value that its column
  // cannot hold without splitting a word says each value with its name instead.
  items(table: FiscalRepresentationTable): Block[] {
    const others = table.columns.map((_, column) => column).filter(c => c !== table.wideColumn)
    const name = (column: number): string => table.columns[column] ?? ''
    let perLine = CELLS_PER_LINE
    const roomOf = (cells: number): number => this.content / cells - SPACE_PT
    while (perLine > 1 && !others.every(c => this.holds(name(c), true, roomOf(perLine)))) {
      perLine -= 1
    }
    const room = roomOf(perLine)
    const grid = (text: (column: number) => string, bold: boolean): Piece[][] => {
      const lines: Piece[][] = []
      others.forEach((column, at) => {
        const piece: Piece = {
          text: text(column),
          x: (at % perLine) * (this.content / perLine),
          width: room,
          bold,
          align: table.numericColumns.includes(column) ? 'right' : 'left'
        }
        if (at % perLine === 0) lines.push([piece])
        else lines[lines.length - 1]?.push(piece)
      })
      return lines
    }
    const names = this.block(
      [
        [{ text: name(table.wideColumn), x: 0, width: this.content, bold: true }],
        ...grid(name, true)
      ],
      { gap: BLOCK_GAP_PT, rule: true }
    )
    const items = table.rows.map((cells, index) => {
      const value = (column: number): string => cells[column] ?? ''
      const whole = others.every(column => this.holds(value(column), false, room))
      const wide = value(table.wideColumn)
      const lines: Piece[][] = whole
        ? [[{ text: wide, x: 0, width: this.content, bold: true }], ...grid(value, false)]
        : [
            ...this.across({ label: name(table.wideColumn), value: wide }),
            ...others.flatMap(column => this.across({ label: name(column), value: value(column) }))
          ]
      return this.block(lines, {
        gap: index === 0 ? 0 : BLOCK_GAP_PT,
        rule: index === table.rows.length - 1
      })
    })
    const [first, ...rest] = items
    if (first === undefined) return [names]
    // The names and the first item are one piece, so that the names are never left alone at the foot of a page
    return [joined(names, first), ...rest.map(item => ({ ...item, lead: names }))]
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
    const lead = block.lead
    if (headed + (lead?.height ?? 0) + block.height > MAX_PAGE_PT) {
      throw new RepresentationTooLargeError()
    }
    if (filled && y + block.gap + block.height + MARGIN_PT > MAX_PAGE_PT) {
      close()
      elements = []
      y = MARGIN_PT
      filled = false
      notices.forEach(place)
      if (lead !== undefined) place(lead)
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
    ...planner.sections(representation.sections),
    ...(representation.table === null ? [] : planner.items(representation.table)),
    ...planner.totals(representation.totals),
    ...planner.rows(representation.footnotes, BLOCK_GAP_PT),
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
