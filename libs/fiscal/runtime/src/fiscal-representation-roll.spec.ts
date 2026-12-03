import { PDFDocument } from 'pdf-lib'
import PDFKitDocument from 'pdfkit'

import { FiscalLimits } from '@platform/core/domain'
import type { FiscalRepresentation } from '@platform/fiscal/sdk'

import { RepresentationTooLargeError, renderRepresentationPdf } from './fiscal-representation-pdf'
import { planRoll, type RollElement, type RollPage } from './fiscal-representation-roll'
import { POINTS_PER_MM, qrModules } from './fiscal-representation-support'

const AT = new Date('2026-11-17T03:30:15.000Z')
const URL_OF_CODE =
  'https://admin.factura.gob.sv/consultaPublica?ambiente=00&codGen=1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED&fechaEmi=2026-11-16'
const NOTICE = 'Documento de prueba: sin valor legal'
const COLUMNS = [
  'N°',
  'Cantidad',
  'Unidad de Medida',
  'Descripción',
  'Precio Unitario',
  'Descuento por ítem',
  'Ventas No Sujetas',
  'Ventas Exentas',
  'Ventas Gravadas'
]
const LARGE = '123456789012.99'

const item = (n: number, description = 'Camisa (M)'): string[] => [
  String(n),
  '999999',
  'Unidad',
  description,
  '99999999.12345678',
  '0.00',
  '0.00',
  '0.00',
  LARGE
]

const representation = (over: Partial<FiscalRepresentation> = {}): FiscalRepresentation => ({
  roll: { widthMm: 80 },
  title: 'Factura',
  name: 'ABC',
  notices: [NOTICE],
  sections: [
    {
      heading: 'Identificación',
      rows: [
        { label: 'Código de Generación', value: '1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED' },
        { label: 'Número de documento de identificación (Receptor)', value: '-' }
      ]
    }
  ],
  table: {
    columns: COLUMNS,
    numericColumns: [0, 1, 4, 5, 6, 7, 8],
    wideColumn: 3,
    rows: [item(1)]
  },
  totals: [{ label: 'Total a pagar', value: LARGE }],
  footnotes: [{ label: 'Valor en letras', value: 'VEINTIOCHO 25/100 DÓLARES' }],
  qrUrl: URL_OF_CODE,
  file: null,
  ...over
})

// A long name with spaces, and a single word longer than the roll
const LONG_NAME = `${'Camisa de algodón peinado con bordado '.repeat(12)}${'X'.repeat(180)}`
const crowded = (): FiscalRepresentation =>
  representation({
    table: {
      columns: COLUMNS,
      numericColumns: [0, 1, 4, 5, 6, 7, 8],
      wideColumn: 3,
      rows: Array.from({ length: 35 }, (_, index) => item(index + 1, LONG_NAME))
    }
  })

const textsOf = (page: RollPage): string[] =>
  page.elements.flatMap(element => (element.kind === 'text' ? [element.text] : []))

const overlapping = (page: RollPage): [RollElement, RollElement][] => {
  const found: [RollElement, RollElement][] = []
  const slack = 0.001
  page.elements.forEach((one, i) =>
    page.elements.slice(i + 1).forEach(two => {
      const apart =
        one.x + one.width <= two.x + slack ||
        two.x + two.width <= one.x + slack ||
        one.y + one.height <= two.y + slack ||
        two.y + two.height <= one.y + slack
      if (!apart) found.push([one, two])
    })
  )
  return found
}

const expectInside = (page: RollPage): void => {
  for (const element of page.elements) {
    expect(element.x).toBeGreaterThan(0)
    expect(element.x + element.width).toBeLessThan(page.width)
    expect(element.y).toBeGreaterThan(0)
    expect(element.y + element.height).toBeLessThan(page.height)
  }
}

describe('the picture of a document on a roll', () => {
  it('is as wide as the roll and as tall as what it holds', async () => {
    const loaded = await PDFDocument.load(await renderRepresentationPdf(representation(), AT))
    expect(loaded.getPageCount()).toBe(1)
    const { width, height } = loaded.getPage(0).getSize()
    expect(width).toBeCloseTo(80 * POINTS_PER_MM, 1)
    const [planned] = planRoll(representation())
    expect(height).toBeCloseTo(planned?.height ?? 0, 1)
    const lowest = Math.max(...(planned?.elements.map(e => e.y + e.height) ?? []))
    // Nothing but the margin is left under the last thing drawn
    expect(height - lowest).toBeLessThan(8 * POINTS_PER_MM)
  })

  it('keeps the width the provider declares', () => {
    expect(planRoll(representation({ roll: { widthMm: 58 } }))[0]?.width).toBeCloseTo(
      58 * POINTS_PER_MM,
      1
    )
  })

  it('clips and overlaps nothing with long names, 35 items and large amounts, and stays one page', async () => {
    const pages = planRoll(crowded())
    expect(pages).toHaveLength(1)
    for (const page of pages) {
      expectInside(page)
      expect(overlapping(page)).toEqual([])
    }
    // A text that did not fit its box would make the file add a page of its own
    const loaded = await PDFDocument.load(await renderRepresentationPdf(crowded(), AT))
    expect(loaded.getPageCount()).toBe(1)
    expect(loaded.getPage(0).getHeight()).toBeCloseTo(pages[0]?.height ?? 0, 1)
  })

  it('keeps every name and value of the model, whole', () => {
    const model = crowded()
    const all = planRoll(model).flatMap(textsOf)
    const joined = all.join('\n')
    for (const column of COLUMNS) expect(joined).toContain(column)
    for (const section of model.sections) {
      expect(joined).toContain(section.heading)
      for (const row of section.rows) {
        expect(all).toContain(row.label)
        expect(all).toContain(row.value)
      }
    }
    for (const row of [...model.totals, ...model.footnotes]) {
      expect(all).toContain(row.label)
      expect(all).toContain(row.value)
    }
    expect(joined).toContain(LONG_NAME)
    expect(
      all.filter(text => text.endsWith(LARGE) && text.startsWith('Ventas Gravadas'))
    ).toHaveLength(35)
  })

  // A code split in the middle cannot be read out or typed
  it('sets a value with no space that does not fit beside its name under it, on one line', () => {
    const code = '1B9D6BCD-BBFD-4B2D-9B5D-AB8DFBBD4BED'
    const control = 'DTE-01-M001P001-000000000000041'
    const [page] = planRoll(
      representation({
        sections: [
          {
            heading: 'Identificación',
            rows: [
              { label: 'Código de Generación', value: code },
              { label: 'Número de Control', value: control },
              { label: 'Versión', value: '2' }
            ]
          }
        ]
      })
    )
    const find = (text: string) =>
      page?.elements.find(element => element.kind === 'text' && element.text === text)
    for (const [label, value] of [
      ['Código de Generación', code],
      ['Número de Control', control]
    ] as const) {
      expect(find(value)?.x).toBeCloseTo(find(label)?.x ?? -1, 3)
      expect(find(value)?.y).toBeGreaterThan(find(label)?.y ?? Infinity)
      // One line of 7 pt
      expect(find(value)?.height).toBeLessThan(10)
    }
    expect(find('2')?.y).toBe(find('Versión')?.y)
  })

  it('refuses a roll narrower than the code and its margins, and takes the ones above', () => {
    for (const widthMm of [0, 44, 52.9]) {
      expect(() => planRoll(representation({ roll: { widthMm } }))).toThrow(RangeError)
    }
    for (const widthMm of [53.1, 58]) {
      const [page] = planRoll(representation({ roll: { widthMm } }))
      expect(page?.elements.length).toBeGreaterThan(0)
      if (page !== undefined) expectInside(page)
    }
  })

  // What is drawn, not only what was planned: every text, rule and module of the code, and no text running past the box planned for it
  it('draws exactly its plan, each text inside its own box', async () => {
    const model = crowded()
    const planned = planRoll(model).flatMap(page => page.elements)
    const texts = planned.flatMap(element => (element.kind === 'text' ? [element] : []))
    const prototype = PDFKitDocument.prototype as unknown as Record<
      'text' | 'rect' | 'stroke',
      (this: { y: number }, ...args: unknown[]) => unknown
    >
    const ends: number[] = []
    const original = prototype.text
    const text = jest.spyOn(prototype, 'text').mockImplementation(function (
      this: { y: number },
      ...args: unknown[]
    ) {
      const result = original.apply(this, args)
      ends.push(this.y)
      return result
    })
    const rect = jest.spyOn(prototype, 'rect')
    const stroke = jest.spyOn(prototype, 'stroke')
    try {
      await renderRepresentationPdf(model, AT)
      expect(text.mock.calls.map(call => call.slice(0, 3))).toEqual(
        texts.map(element => [element.text, element.x, element.y])
      )
      texts.forEach((element, index) =>
        expect(ends[index]).toBeLessThanOrEqual(element.y + element.height + 0.001)
      )
      expect(stroke).toHaveBeenCalledTimes(planned.filter(one => one.kind === 'rule').length)
      const dark = qrModules(URL_OF_CODE).flat().filter(Boolean).length
      // The white ground of the code and one square for each dark module
      expect(rect).toHaveBeenCalledTimes(dark + 1)
    } finally {
      jest.restoreAllMocks()
    }
  })

  it('refuses a text that is alone taller than a page can be', () => {
    const lines = 'a\n'.repeat(2400)
    expect(() =>
      planRoll(representation({ footnotes: [{ label: 'Observaciones', value: lines }] }))
    ).toThrow(RepresentationTooLargeError)
  })

  it('puts the warning of a test document first, in bold', () => {
    const first = planRoll(representation())[0]?.elements[0]
    expect(first).toMatchObject({ kind: 'text', text: NOTICE, bold: true })
  })

  it('draws a code in a box of 45 mm, centred, with modules a thermal head can print and its address under it', () => {
    const [page] = planRoll(representation())
    const code = page?.elements.find(element => element.kind === 'qr')
    expect(code?.width).toBeCloseTo(45 * POINTS_PER_MM, 3)
    // The modules and the four of quiet zone on each side: at 203 dpi a dot is 0.125 mm, so a module is above five dots
    expect(45 / (qrModules(URL_OF_CODE).length + 8)).toBeGreaterThan(0.7)
    expect(code?.height).toBe(code?.width)
    expect((code?.x ?? 0) * 2 + (code?.width ?? 0)).toBeCloseTo(page?.width ?? 0, 3)
    const address = page?.elements.find(
      element => element.kind === 'text' && element.text === URL_OF_CODE
    )
    expect(address?.y).toBeGreaterThanOrEqual((code?.y ?? 0) + (code?.height ?? 0))
  })

  it('goes on to another page only above the tallest page of a PDF, with the warning on each and no item lost', async () => {
    const rows = Array.from({ length: FiscalLimits.REPRESENTATION_MAX_TABLE_ROWS }, (_, index) =>
      item(index + 1)
    )
    const model = representation({
      table: { columns: COLUMNS, numericColumns: [0], wideColumn: 3, rows }
    })
    const pages = planRoll(model)
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) {
      expect(page.height).toBeLessThanOrEqual(14_400)
      expect(textsOf(page)[0]).toBe(NOTICE)
      expectInside(page)
    }
    expect(pages.flatMap(textsOf).filter(text => text.startsWith('N°: '))).toHaveLength(rows.length)
    const loaded = await PDFDocument.load(await renderRepresentationPdf(model, AT))
    expect(loaded.getPageCount()).toBe(pages.length)
  }, 120_000)

  it('is the same file every time for the same model and date', async () => {
    const one = await renderRepresentationPdf(crowded(), AT)
    const two = await renderRepresentationPdf(crowded(), AT)
    expect(one.equals(two)).toBe(true)
  })

  it('refuses what a sheet refuses', async () => {
    const long = 'x'.repeat(FiscalLimits.REPRESENTATION_MAX_TEXT_CHARS + 1)
    await expect(
      renderRepresentationPdf(
        representation({ footnotes: [{ label: 'Observaciones', value: long }] }),
        AT
      )
    ).rejects.toBeInstanceOf(RepresentationTooLargeError)
  })
})
