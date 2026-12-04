import { FiscalEnvironment, PaymentMethod, TaxTreatment } from '@platform/core/domain'
import type { FiscalReturnInput, StoredFiscalDocument } from '@platform/fiscal/sdk'

import { SvBuildError, SvDocumentTypes, SvProviderDataKeys, SvReturnRefusals } from './sv-constants'
import { buildReturnEvent } from './sv-return'
import {
  acceptedDocument,
  BUSINESS,
  CONSUMER,
  ISSUER,
  line,
  purchase,
  schemaErrors
} from './testing/sv-fixtures'

// The parent of the fixtures: 2 x $11.30 (item 1) and $5.65 of shipping (item 2), dated 2026-11-16 in El Salvador
const EVENT_UUID = '7f1c2a4e-9b3d-4c6a-8e21-5d0f9a7b3c11'
const NOW = '2026-11-18T15:00:00.000Z'

const input = (over: Partial<FiscalReturnInput> = {}): FiscalReturnInput => ({
  documentUuid: EVENT_UUID,
  issuedAt: NOW,
  issuer: ISSUER,
  original: acceptedDocument(),
  lines: [{ line: 0, quantity: 2, quantityReturnedBefore: 0 }],
  ...over
})

type Row = Record<string, unknown>
// The payload of a kept document, as a spec changes it
type Kept = Record<string, unknown>
const build = (over: Partial<FiscalReturnInput> = {}) => {
  const built = buildReturnEvent(input(over))
  return {
    built,
    items: built.payload['cuerpoDocumento'] as Row[],
    summary: built.payload['resumen'] as Row
  }
}

const refusalOf = (over: Partial<FiscalReturnInput>): string => {
  try {
    buildReturnEvent(input(over))
  } catch (error) {
    if (error instanceof SvBuildError) return error.code
    throw error
  }
  return 'built'
}

// The kept document with one figure changed, the way a document this package does not make could hold it
const tampered = (
  change: (payload: Kept) => void,
  original: StoredFiscalDocument = acceptedDocument()
): StoredFiscalDocument => {
  const payload = JSON.parse(JSON.stringify(original.payload)) as Kept
  change(payload)
  return { ...original, payload }
}
const itemOf = (payload: Kept): Row => {
  const [first] = payload['cuerpoDocumento'] as Row[]
  if (first === undefined) throw new Error('a document with no item')
  return first
}
const summaryOf = (payload: Kept): Row => payload['resumen'] as Row

describe('the event of return of an invoice', () => {
  it('is valid against the schema of the authority and names the document it returns goods of', () => {
    const original = acceptedDocument()
    const { built } = build({ original })
    const id = original.payload['identificacion'] as { codigoGeneracion: string; fecEmi: string }
    expect(schemaErrors('18', built.payload)).toEqual([])
    expect(built.documentType).toBe('18')
    expect(built.missingReceiverFields).toEqual([])
    expect(built.payload['identificacion']).toEqual({
      version: 1,
      ambiente: '00',
      tipoModelo: 1,
      tipoOperacion: 1,
      tipoEvento: '18',
      tipoContingencia: null,
      motivoContin: null,
      codigoGeneracion: EVENT_UUID.toUpperCase(),
      fecEmi: '2026-11-18',
      horEmi: '09:00:00',
      fusion: null,
      tipoMoneda: 'USD'
    })
    expect(built.payload['documentoRelacionado']).toEqual([
      { tipoDocumento: '01', codigoGeneracion: id.codigoGeneracion, fechaEmision: id.fecEmi }
    ])
    expect(built.payload['emisor']).toEqual({
      nit: '06140101011011',
      nombre: 'Tienda Demo S.A. de C.V.',
      codEstableMH: 'M001',
      codEstable: null,
      codPuntoVentaMH: 'P001',
      codPuntoVenta: null,
      recintoFiscal: null,
      tipoRegimen: null,
      regimen: null,
      tipoItemExpor: null
    })
    expect(built.payload['ventaTercero']).toBeNull()
    expect(built.payload['compraTercero']).toBeNull()
    expect(built.payload['apendice']).toBeNull()
  })

  it('says what comes back with the tax inside the price, as the invoice did', () => {
    const { items, summary } = build()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      numItem: 1,
      cantidad: 2,
      precioUni: 11.3,
      montoDescu: 0,
      codTributo: null,
      tributos: null,
      ventaNoSuj: 0,
      ventaExenta: 0,
      ventaGravada: 22.6,
      compra: 0,
      // 22.60 / 1.13 x 13 %
      ivaItem: 2.6,
      noGravado: 0,
      ivaRete: 0,
      reteRenta: 0
    })
    expect(summary).toMatchObject({
      totalNoSuj: 0,
      totalExenta: 0,
      totalGravada: 22.6,
      totalCompraExcluidos: 0,
      subTotalVentas: 22.6,
      tributos: null,
      montoTotalOperacion: 22.6,
      ivaRete: 0,
      reteRenta: 0,
      totalNoGravado: 0,
      totalPagar: 22.6,
      totalNoOnerosas: 0,
      totalIva: 2.6,
      saldoFavor: 0
    })
  })

  it('takes only the units that come back', () => {
    const { items, summary } = build({
      lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }]
    })
    expect(items[0]).toMatchObject({ cantidad: 1, ventaGravada: 11.3, ivaItem: 1.3 })
    expect(summary).toMatchObject({ totalPagar: 11.3, totalIva: 1.3 })
  })

  it('shares the discount by the running total: partial returns add up to the line exactly', () => {
    // 3 x $10.00 less $1.00: $29.00, of which $3.34 of tax
    const original = acceptedDocument({
      lines: [line({ quantity: 3, unitPriceCents: 1000, totalCents: 3000, taxCents: 334 })],
      shippingCents: 0,
      shippingTaxCents: 0,
      discountCents: 100,
      totalCents: 2900,
      taxCents: 334
    })
    const parts = [0, 1, 2].map(before => {
      const { built, items } = build({
        original,
        lines: [{ line: 0, quantity: 1, quantityReturnedBefore: before }]
      })
      expect(schemaErrors('18', built.payload)).toEqual([])
      const [only] = items
      if (only === undefined) throw new Error('an event with no item')
      return only
    })
    const cents = (key: string): number[] => parts.map(part => Math.round(Number(part[key]) * 100))
    expect(cents('ventaGravada')).toEqual([967, 966, 967])
    expect(cents('montoDescu')).toEqual([33, 34, 33])
  })

  it('keeps an exempt and a not subject line apart, with no tax', () => {
    const original = acceptedDocument({
      lines: [
        line({
          quantity: 1,
          unitPriceCents: 500,
          totalCents: 500,
          taxCents: 0,
          taxRateBps: null,
          taxTreatment: TaxTreatment.EXEMPT
        }),
        line({
          quantity: 1,
          unitPriceCents: 700,
          totalCents: 700,
          taxCents: 0,
          taxRateBps: null,
          taxTreatment: TaxTreatment.NOT_SUBJECT
        })
      ],
      shippingCents: 0,
      shippingTaxCents: 0,
      totalCents: 1200,
      taxCents: 0
    })
    const { built, items, summary } = build({
      original,
      lines: [
        { line: 1, quantity: 1, quantityReturnedBefore: 0 },
        { line: 0, quantity: 1, quantityReturnedBefore: 0 }
      ]
    })
    expect(schemaErrors('18', built.payload)).toEqual([])
    expect(items.map(item => item['numItem'])).toEqual([1, 2])
    expect(items[0]).toMatchObject({ ventaNoSuj: 7, ventaExenta: 0, ventaGravada: 0, ivaItem: 0 })
    expect(items[1]).toMatchObject({ ventaNoSuj: 0, ventaExenta: 5, ventaGravada: 0, ivaItem: 0 })
    expect(summary).toMatchObject({
      totalNoSuj: 7,
      totalExenta: 5,
      subTotalVentas: 12,
      totalIva: 0,
      totalPagar: 12
    })
  })

  it('repeats the receiver of the invoice, and says none when it had none', () => {
    expect(build().built.payload['documento']).toBeNull()
    const receiver = {
      ...CONSUMER,
      name: 'Ana Pérez',
      taxId: '01234567-8',
      documentType: '13',
      email: 'ana@example.test',
      phone: '7777-0000'
    }
    const original = acceptedDocument({ receiver })
    expect(original.documentType).toBe(SvDocumentTypes.INVOICE)
    const { built } = build({ original })
    const kept = original.payload['receptor'] as Row
    expect(kept['numDocumento']).toEqual(expect.any(String))
    expect(schemaErrors('18', built.payload)).toEqual([])
    expect(built.payload['documento']).toEqual({
      tipoDocumento: kept['tipoDocumento'] ?? null,
      numDocumento: kept['numDocumento'] ?? null,
      nombre: kept['nombre'] ?? null,
      codPais: null,
      nombrePais: null,
      telefono: kept['telefono'] ?? null,
      correo: kept['correo'] ?? null
    })
  })

  it('is pure: the same input makes the same event', () => {
    const same = input()
    expect(buildReturnEvent(same)).toEqual(buildReturnEvent(same))
  })
})

describe('the event of return of an invoice of an excluded subject', () => {
  // 3 x $12.50 bought from a person: $37.50
  const bought = (withheld = 0): StoredFiscalDocument =>
    acceptedDocument(
      purchase({
        withheldIncomeTaxCents: withheld,
        payments: [{ method: PaymentMethod.CASH, amountCents: 3750 - withheld, reference: null }]
      })
    )

  it('says the purchase that comes back, with no sale and no tax', () => {
    const { built, items, summary } = build({
      original: bought(),
      lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }]
    })
    expect(schemaErrors('18', built.payload)).toEqual([])
    expect(built.payload['documentoRelacionado']).toMatchObject([{ tipoDocumento: '14' }])
    expect(items[0]).toMatchObject({
      compra: 12.5,
      ventaGravada: 0,
      ventaExenta: 0,
      ventaNoSuj: 0,
      ivaItem: 0,
      reteRenta: 0,
      tributos: null,
      codTributo: null
    })
    expect(summary).toMatchObject({
      totalCompraExcluidos: 12.5,
      subTotalVentas: 12.5,
      totalPagar: 12.5,
      totalIva: 0,
      reteRenta: 0,
      saldoFavor: 0
    })
    expect(built.payload['documento']).toMatchObject({ nombre: 'Juan Pérez Ramos' })
  })

  it('gives back the income tax withheld on what comes back, and never more than was withheld', () => {
    const original = bought(375)
    const withheld = [0, 1, 2].map(before => {
      const { built, summary } = build({
        original,
        lines: [{ line: 0, quantity: 1, quantityReturnedBefore: before }]
      })
      expect(schemaErrors('18', built.payload)).toEqual([])
      expect(Math.round(Number(summary['totalPagar']) * 100)).toBe(
        1250 - Math.round(Number(summary['reteRenta']) * 100)
      )
      return Math.round(Number(summary['reteRenta']) * 100)
    })
    expect(withheld).toEqual([125, 125, 125])
  })

  it('gives each item its share of a withholding, with no rounding left to pile on one of them', () => {
    // Twenty items of $10.04: $200.80, of which $20.08 withheld
    const original = acceptedDocument(
      purchase({
        lines: Array.from({ length: 20 }, () =>
          line({
            quantity: 1,
            unitPriceCents: 1004,
            totalCents: 1004,
            taxRateBps: null,
            taxCents: 0,
            taxTreatment: null
          })
        ),
        totalCents: 20080,
        withheldIncomeTaxCents: 2008,
        payments: [{ method: PaymentMethod.CASH, amountCents: 18072, reference: null }]
      })
    )
    const withheld = Array.from({ length: 20 }, (_, index) =>
      Math.round(
        Number(
          build({ original, lines: [{ line: index, quantity: 1, quantityReturnedBefore: 0 }] })
            .summary['reteRenta']
        ) * 100
      )
    )
    expect(withheld.every(cents => cents === 100 || cents === 101)).toBe(true)
    expect(withheld.reduce((sum, cents) => sum + cents, 0)).toBe(2008)
  })

  it('returns a purchase of a service named like the shipping fee: a purchase has none', () => {
    const original = acceptedDocument(
      purchase({
        lines: [
          line({
            description: 'Servicio de envío',
            quantity: 1,
            unitPriceCents: 3750,
            totalCents: 3750,
            taxRateBps: null,
            taxCents: 0,
            taxTreatment: null,
            itemKind: 'service',
            unit: '99'
          })
        ]
      })
    )
    expect(
      refusalOf({ original, lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }] })
    ).toBe('built')
  })

  it('refuses a withholding that is not the tenth the authority computes', () => {
    expect(refusalOf({ original: bought(100) })).toBe(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  })
})

describe('what the event of return refuses', () => {
  it('refuses a document the authority gave no seal', () => {
    const original = acceptedDocument()
    expect(refusalOf({ original: { ...original, providerData: null } })).toBe(
      SvReturnRefusals.DOCUMENT_INCOMPLETE
    )
  })

  it('refuses a document of another type', () => {
    const original = acceptedDocument({ receiver: BUSINESS, pricesIncludeTax: true })
    expect(original.documentType).toBe(SvDocumentTypes.TAX_CREDIT)
    expect(refusalOf({ original })).toBe(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  })

  it('refuses another issuer, and another environment, than the document', () => {
    expect(refusalOf({ issuer: { ...ISSUER, taxId: '0614-999999-101-1' } })).toBe(
      SvReturnRefusals.ISSUER_MISMATCH
    )
    expect(refusalOf({ issuer: { ...ISSUER, environment: FiscalEnvironment.PRODUCTION } })).toBe(
      SvReturnRefusals.ISSUER_MISMATCH
    )
  })

  it('refuses an issuer with no code of establishment or point of sale', () => {
    expect(refusalOf({ issuer: { ...ISSUER, establishmentCode: null } })).toBe(
      SvReturnRefusals.ISSUER_INCOMPLETE
    )
    expect(refusalOf({ issuer: { ...ISSUER, pointOfSaleCode: 'x' } })).toBe(
      SvReturnRefusals.ISSUER_INCOMPLETE
    )
  })

  it.each([
    ['no line', []],
    ['a line twice', [0, 0]],
    ['a line the document has not', [9]],
    ['a negative line', [-1]],
    ['the shipping fee', [1]]
  ])('refuses %s', (_name, lines) => {
    expect(
      refusalOf({
        lines: lines.map(index => ({ line: index, quantity: 1, quantityReturnedBefore: 0 }))
      })
    ).toBe(SvReturnRefusals.LINES_INVALID)
  })

  it.each([
    [0, 0],
    [1.5, 0],
    [3, 0],
    [1, 2],
    [1, -1],
    [1, 0.5]
  ])('refuses %p units after %p', (quantity, quantityReturnedBefore) => {
    expect(refusalOf({ lines: [{ line: 0, quantity, quantityReturnedBefore }] })).toBe(
      SvReturnRefusals.QUANTITY_INVALID
    )
  })

  it('dates the event inside three months of the day the document was generated', () => {
    // The last day, and the one after it, in El Salvador
    expect(refusalOf({ issuedAt: '2027-02-16T18:00:00.000Z' })).toBe('built')
    expect(refusalOf({ issuedAt: '2027-02-17T06:00:00.000Z' })).toBe(SvReturnRefusals.TERM_PASSED)
    expect(refusalOf({ issuedAt: '2026-11-15T18:00:00.000Z' })).toBe(SvReturnRefusals.DATE_INVALID)
    expect(refusalOf({ issuedAt: 'tomorrow' })).toBe(SvReturnRefusals.DATE_INVALID)
  })

  it('refuses an identifier that is not one, or that is the one of the document', () => {
    expect(refusalOf({ documentUuid: 'abc' })).toBe(SvReturnRefusals.DOCUMENT_INCOMPLETE)
    const original = acceptedDocument()
    const code = (original.payload['identificacion'] as Row)['codigoGeneracion']
    expect(refusalOf({ original, documentUuid: String(code).toLowerCase() })).toBe(
      SvReturnRefusals.DOCUMENT_INCOMPLETE
    )
  })

  it.each<[string, (payload: Kept) => void]>([
    ['VAT withheld', payload => (summaryOf(payload)['ivaRete'] = 1)],
    ['a charge outside the base', payload => (summaryOf(payload)['totalNoGravado'] = 1)],
    ['a charge outside the base on an item', payload => (itemOf(payload)['noGravado'] = 1)],
    ['a global discount on taxed sales', payload => (summaryOf(payload)['descuGravada'] = 1)],
    ['a global discount on exempt sales', payload => (summaryOf(payload)['descuExenta'] = 1)],
    ['a global discount on not subject sales', payload => (summaryOf(payload)['descuNoSuj'] = 1)],
    ['a global discount of a purchase', payload => (summaryOf(payload)['descu'] = 1)],
    ['a tribute in the summary', payload => (summaryOf(payload)['tributos'] = [{}])],
    ['a balance in favour', payload => (summaryOf(payload)['saldoFavor'] = -1)],
    ['a tribute on an item', payload => (itemOf(payload)['tributos'] = ['C3'])],
    ['a tribute subject to VAT', payload => (itemOf(payload)['codTributo'] = 'A8')],
    ['an item that is a tribute', payload => (itemOf(payload)['tipoItem'] = 4)],
    ['a sale for a third party', payload => (payload['ventaTercero'] = {})]
  ])('refuses a document with %s', (_name, change) => {
    expect(refusalOf({ original: tampered(change) })).toBe(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  })

  it.each<[string, (payload: Kept) => void]>([
    ['an item that does not add up', payload => (itemOf(payload)['ventaGravada'] = 20)],
    ['an amount that is not cents', payload => (itemOf(payload)['precioUni'] = 11.305)],
    ['no items', payload => (payload['cuerpoDocumento'] = 'none')],
    ['no generation date', payload => delete (payload['identificacion'] as Row)['fecEmi']]
  ])('refuses a document with %s', (_name, change) => {
    expect(refusalOf({ original: tampered(change) })).toBe(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  })

  it('refuses a return of nothing of value', () => {
    const original = acceptedDocument({
      lines: [
        line({
          quantity: 1,
          unitPriceCents: 0,
          totalCents: 0,
          taxCents: 0,
          taxRateBps: null,
          taxTreatment: TaxTreatment.EXEMPT
        })
      ],
      shippingCents: 565,
      shippingTaxCents: 65,
      totalCents: 565,
      taxCents: 65
    })
    expect(
      refusalOf({ original, lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }] })
    ).toBe(SvReturnRefusals.NOTHING_TO_RETURN)
  })

  it('returns goods sold under the name of the shipping fee, on an order with no fee', () => {
    const original = acceptedDocument({
      lines: [line({ description: 'Servicio de envío' })],
      shippingCents: 0,
      shippingTaxCents: 0,
      totalCents: 2260,
      taxCents: 260
    })
    expect(refusalOf({ original })).toBe('built')
  })

  it('keeps the seal of the document out of the event', () => {
    const original = acceptedDocument()
    const seal = String(original.providerData?.[SvProviderDataKeys.RECEPTION_SEAL])
    expect(JSON.stringify(build({ original }).built.payload)).not.toContain(seal)
  })
})
