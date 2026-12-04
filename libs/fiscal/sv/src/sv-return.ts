import type {
  BuiltDocument,
  FiscalReturnInput,
  FiscalReturnLine,
  StoredFiscalDocument
} from '@platform/fiscal/sdk'

import {
  SvBuildError,
  SvCodePatterns,
  SvCurrency,
  SvDocumentTypes,
  SvEnvironmentCodes,
  SvItemDefaults,
  SvLimits,
  SvReturn,
  SvReturnRefusals,
  SvShippingLine,
  SvVat
} from './sv-constants'
import { allocate, dollars, dollars8, roundDiv, SCALE_8 } from './sv-decimal'
import { recordOf, textOf } from './sv-http'
import { addMonths, invalidatedOf } from './sv-invalidation'
import { digitsOf } from './sv-parties'
import { salvadorMoment } from './sv-time'
import { amountInWords } from './sv-words'

// The event of return (Normativa v2.0 13.3, Anexo V p. 123-134; schema `fe-eret-v1`): goods of an accepted invoice, or of an invoice of an
// excluded subject, that come back. Pure. Every figure comes from the document as it was kept, so an event never says more than it did; what
// a document of this package never holds (a VAT withholding, a global discount, a charge outside the base, a tribute apart from the VAT) is
// refused, never guessed.

type Kind = typeof SvDocumentTypes.INVOICE | typeof SvDocumentTypes.EXCLUDED_SUBJECT
type Row = Readonly<Record<string, unknown>>

const refuse = (code: (typeof SvReturnRefusals)[keyof typeof SvReturnRefusals]): never => {
  throw new SvBuildError(code)
}

// A figure of the kept document as whole cents: anything else is a document that cannot be read
function centsOf(value: unknown): number {
  const cents = typeof value === 'number' ? Math.round(value * 100) : Number.NaN
  if (!Number.isSafeInteger(cents) || cents < 0 || Math.abs(Number(value) * 100 - cents) > 1e-6) {
    return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  }
  return cents
}

// A field that must be empty in a document this event is built for: absent, null or zero
const mustBeEmpty = (value: unknown): void => {
  if (value !== undefined && value !== null && value !== 0) {
    refuse(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  }
}

interface Parent {
  readonly kind: Kind
  readonly code: string
  readonly issueDate: string
  readonly items: readonly Row[]
  readonly summary: Row
  // The income tax withheld on each item of an invoice of an excluded subject, which add up to what the document withheld
  readonly withheld: readonly number[]
}

const tenth = (cents: number): number =>
  Number(roundDiv(BigInt(cents) * BigInt(SvReturn.INCOME_TAX_PERCENT), 100n))

// The document withheld either nothing or the tenth the authority computes (to the hundredth it tolerates): each item withheld its share of
// it by what it cost, the cents of the rounding spread among the items with the most left over, never piled on one of them
function withheldPerItem(items: readonly Row[], summary: Row): number[] {
  const total = centsOf(summary['reteRenta'])
  const purchases = items.map(item => centsOf(item['compra']))
  if (total === 0) return purchases.map(() => 0)
  const bought = purchases.reduce((sum, value) => sum + value, 0)
  if (bought === 0 || Math.abs(total - tenth(bought)) > SvLimits.TOLERANCE_CENTS) {
    return refuse(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  }
  return allocate(total, purchases)
}

function parentOf(original: StoredFiscalDocument, input: FiscalReturnInput): Parent {
  const sealed = invalidatedOf(original)
  if (sealed === null) return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  const kind = sealed.type
  if (kind !== SvDocumentTypes.INVOICE && kind !== SvDocumentTypes.EXCLUDED_SUBJECT) {
    return refuse(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
  }
  const identification = recordOf(original.payload['identificacion'])
  if (
    textOf(identification['ambiente']) !== SvEnvironmentCodes[input.issuer.environment] ||
    textOf(recordOf(original.payload['emisor'])['nit']) !== digitsOf(input.issuer.taxId)
  ) {
    return refuse(SvReturnRefusals.ISSUER_MISMATCH)
  }
  const list = original.payload['cuerpoDocumento']
  if (!Array.isArray(list) || list.length === 0) {
    return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  }
  const items = list.map(recordOf)
  const summary = recordOf(original.payload['resumen'])
  mustBeEmpty(original.payload['ventaTercero'])
  for (const field of [
    'ivaRete',
    'totalNoGravado',
    'descuNoSuj',
    'descuExenta',
    'descuGravada',
    'descu',
    'saldoFavor',
    'tributos'
  ]) {
    mustBeEmpty(summary[field])
  }
  for (const item of items) {
    for (const field of ['noGravado', 'tributos', 'codTributo']) mustBeEmpty(item[field])
    if (item['tipoItem'] === SvItemDefaults.KIND_OTHER_CHARGES) {
      refuse(SvReturnRefusals.DOCUMENT_UNSUPPORTED)
    }
  }
  return {
    kind,
    code: sealed.generationCode,
    issueDate: sealed.issueDate,
    items,
    summary,
    withheld:
      kind === SvDocumentTypes.EXCLUDED_SUBJECT
        ? withheldPerItem(items, summary)
        : items.map(() => 0)
  }
}

function emitter(input: FiscalReturnInput): Record<string, unknown> {
  const issuer = input.issuer
  const nit = digitsOf(issuer.taxId)
  const name = issuer.legalName.trim()
  const establishment = (issuer.establishmentCode ?? '').trim()
  const pointOfSale = (issuer.pointOfSaleCode ?? '').trim()
  if (
    !SvCodePatterns.TAX_ID.test(nit) ||
    name === '' ||
    name.length > SvLimits.NAME_MAX ||
    !SvCodePatterns.ESTABLISHMENT.test(establishment) ||
    !SvCodePatterns.POINT_OF_SALE.test(pointOfSale)
  ) {
    return refuse(SvReturnRefusals.ISSUER_INCOMPLETE)
  }
  // Where the event is sent from, which need not be where the document was made (Anexo V, section 3)
  return {
    nit,
    nombre: name,
    codEstableMH: establishment,
    codEstable: null,
    codPuntoVentaMH: pointOfSale,
    codPuntoVenta: null,
    recintoFiscal: null,
    tipoRegimen: null,
    regimen: null,
    tipoItemExpor: null
  }
}

// The receiver as the document had it (Anexo V, fields 49 to 55); null when it had none
function receiverOf(original: StoredFiscalDocument): Record<string, unknown> | null {
  const receiver = original.payload['receptor']
  if (receiver === null || receiver === undefined) return null
  const kept = recordOf(receiver)
  const phone = textOf(kept['telefono'])
  return {
    tipoDocumento: textOf(kept['tipoDocumento']),
    numDocumento: textOf(kept['numDocumento']),
    nombre: textOf(kept['nombre']),
    codPais: null,
    nombrePais: null,
    telefono: phone !== null && phone.length >= SvLimits.PHONE_MIN ? phone : null,
    correo: textOf(kept['correo'])
  }
}

interface Returned {
  readonly item: Row
  readonly quantity: number
  readonly priceCents: number
  readonly discountCents: number
  readonly notSubjectCents: number
  readonly exemptCents: number
  readonly taxedCents: number
  readonly purchaseCents: number
  readonly withheldCents: number
}

const COLUMNS = ['ventaNoSuj', 'ventaExenta', 'ventaGravada'] as const

// The shipping fee the sale builder adds after the lines of an order is no line of it: the last item of an invoice, one service under its
// name. A purchase never has one
const isShippingFee = (parent: Parent, position: number, item: Row): boolean =>
  parent.kind === SvDocumentTypes.INVOICE &&
  position === parent.items.length - 1 &&
  item['descripcion'] === SvShippingLine.DESCRIPTION &&
  item['tipoItem'] === SvItemDefaults.KIND_SERVICE &&
  item['uniMedida'] === SvItemDefaults.UNIT_OTHER &&
  item['cantidad'] === 1

function returnedItem(parent: Parent, wanted: FiscalReturnLine): Returned {
  const item = parent.items[wanted.line]
  if (item === undefined || isShippingFee(parent, wanted.line, item)) {
    return refuse(SvReturnRefusals.LINES_INVALID)
  }
  const total = item['cantidad']
  const { quantity, quantityReturnedBefore: before } = wanted
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1) {
    return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  }
  if (
    !Number.isSafeInteger(quantity) ||
    !Number.isSafeInteger(before) ||
    quantity < 1 ||
    before < 0 ||
    before + quantity > total
  ) {
    return refuse(SvReturnRefusals.QUANTITY_INVALID)
  }
  // The share of a figure of the line for these units, by the running total: the shares of every return of the line add up to the figure
  const share = (cents: number): number => {
    const upTo = (units: number): bigint => roundDiv(BigInt(cents) * BigInt(units), BigInt(total))
    return Number(upTo(before + quantity) - upTo(before))
  }
  const purchase = parent.kind === SvDocumentTypes.EXCLUDED_SUBJECT
  const price = centsOf(item['precioUni'])
  const discount = centsOf(item['montoDescu'])
  const amounts = purchase
    ? [centsOf(item['compra'])]
    : COLUMNS.map(column => centsOf(item[column]))
  const kept = amounts.reduce((sum, value) => sum + value, 0)
  // What the item was sold (or bought) for is its units by their price, less its discount
  if (Math.abs(price * total - discount - kept) > SvLimits.TOLERANCE_CENTS) {
    return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  }
  const shares = amounts.map(share)
  const value = shares.reduce((sum, one) => sum + one, 0)
  return {
    item,
    quantity,
    priceCents: price,
    // A line with no discount comes back with none; one with a discount gives back its share of it
    discountCents: discount === 0 ? 0 : Math.max(0, price * quantity - value),
    notSubjectCents: purchase ? 0 : (shares[0] ?? 0),
    exemptCents: purchase ? 0 : (shares[1] ?? 0),
    taxedCents: purchase ? 0 : (shares[2] ?? 0),
    purchaseCents: purchase ? value : 0,
    withheldCents: share(parent.withheld[wanted.line] ?? 0)
  }
}

// The tax inside a taxed sale, sales / 1.13 x 13 %, to eight decimals (Anexo V, field 83)
const taxInside = (cents: number): bigint =>
  roundDiv(BigInt(cents) * BigInt(SvVat.RATE_BPS / 100) * 1_000_000n, SvVat.DIVISOR)

function body(parent: Parent, returned: readonly Returned[]): Record<string, unknown> {
  const sum = (pick: (one: Returned) => number): number =>
    returned.reduce((total, one) => total + pick(one), 0)
  const notSubject = sum(one => one.notSubjectCents)
  const exempt = sum(one => one.exemptCents)
  const taxed = sum(one => one.taxedCents)
  const purchases = sum(one => one.purchaseCents)
  const withheld = sum(one => one.withheldCents)
  const operations = notSubject + exempt + taxed + purchases
  if (operations === 0) return refuse(SvReturnRefusals.NOTHING_TO_RETURN)
  const tax = returned.reduce((total, one) => total + taxInside(one.taxedCents), 0n)
  // Anexo V, field 105: the total to pay is the operation less what was withheld (there is no VAT withheld nor charge outside the base here)
  const toPay = operations - withheld
  return {
    cuerpoDocumento: returned.map((one, index) => ({
      numItem: index + 1,
      tipoItem: one.item['tipoItem'],
      codigoGeneracion: parent.code,
      cantidad: one.quantity,
      precioUni: dollars(one.priceCents),
      descripcion: one.item['descripcion'],
      codigo: one.item['codigo'] ?? null,
      uniMedida: one.item['uniMedida'],
      montoDescu: dollars(one.discountCents),
      codTributo: null,
      ventaNoSuj: dollars(one.notSubjectCents),
      ventaExenta: dollars(one.exemptCents),
      ventaGravada: dollars(one.taxedCents),
      compra: dollars(one.purchaseCents),
      tributos: null,
      psv: typeof one.item['psv'] === 'number' ? one.item['psv'] : 0,
      ivaItem: dollars8(taxInside(one.taxedCents)),
      noGravado: 0,
      seguro: 0,
      flete: 0,
      ivaRete: 0,
      reteRenta: dollars(one.withheldCents)
    })),
    resumen: {
      totalNoSuj: dollars(notSubject),
      totalExenta: dollars(exempt),
      totalGravada: dollars(taxed),
      totalCompraExcluidos: dollars(purchases),
      subTotalVentas: dollars(operations),
      tributos: null,
      totalSeguro: 0,
      totalFlete: 0,
      montoTotalOperacion: dollars(operations),
      ivaRete: 0,
      reteRenta: dollars(withheld),
      totalNoGravado: 0,
      totalPagar: dollars(toPay),
      totalLetras: amountInWords(toPay),
      totalNoOnerosas: 0,
      // Informative: the sum of the tax of the items (field 108)
      totalIva: dollars(Number(roundDiv(tax * 100n, SCALE_8))),
      saldoFavor: 0
    }
  }
}

export function buildReturnEvent(input: FiscalReturnInput): BuiltDocument {
  const parent = parentOf(input.original, input)
  const code = input.documentUuid.toUpperCase()
  if (!SvCodePatterns.GENERATION_CODE.test(code) || code === parent.code) {
    return refuse(SvReturnRefusals.DOCUMENT_INCOMPLETE)
  }
  if (Number.isNaN(Date.parse(input.issuedAt))) return refuse(SvReturnRefusals.DATE_INVALID)
  const moment = salvadorMoment(input.issuedAt)
  if (moment.date < parent.issueDate) return refuse(SvReturnRefusals.DATE_INVALID)
  if (moment.date > addMonths(parent.issueDate, SvReturn.TERM_MONTHS)) {
    return refuse(SvReturnRefusals.TERM_PASSED)
  }
  const lines = input.lines.map(wanted => wanted.line)
  if (
    lines.length === 0 ||
    lines.length > SvLimits.ITEMS_MAX ||
    new Set(lines).size !== lines.length
  ) {
    return refuse(SvReturnRefusals.LINES_INVALID)
  }
  const returned = input.lines.map(wanted => returnedItem(parent, wanted))
  return {
    documentType: SvReturn.EVENT_TYPE,
    payload: {
      identificacion: {
        version: SvReturn.VERSION,
        ambiente: SvEnvironmentCodes[input.issuer.environment],
        tipoModelo: SvReturn.MODEL_NORMAL,
        tipoOperacion: SvReturn.OPERATION_NORMAL,
        tipoEvento: SvReturn.EVENT_TYPE,
        tipoContingencia: null,
        motivoContin: null,
        codigoGeneracion: code,
        fecEmi: moment.date,
        horEmi: moment.time,
        fusion: null,
        tipoMoneda: SvCurrency
      },
      documentoRelacionado: [
        {
          tipoDocumento: parent.kind,
          codigoGeneracion: parent.code,
          fechaEmision: parent.issueDate
        }
      ],
      emisor: emitter(input),
      documento: receiverOf(input.original),
      ventaTercero: null,
      compraTercero: null,
      ...body(parent, returned),
      apendice: null
    },
    missingReceiverFields: []
  }
}
