import {
  ExcludedSubjectLimits,
  ExcludedSubjectProblems,
  FiscalAnnexInvoiceStates,
  FiscalAnnexNotices
} from '@platform/core/domain'
import {
  FiscalAnnexError,
  type FiscalAnnexExcludedSubjectPurchase,
  type FiscalAnnexFile,
  type FiscalAnnexPeriod
} from '@platform/fiscal/sdk'

import { annexMoney, dateCell, fileOf, periodKey, textCell } from './sv-annexes'
import { SvAnnex, SvAnnexErrors, SvAnnexIds } from './sv-constants'
import { excludedSubjectPurchaseProblems } from './sv-excluded-subject'
import { salvadorMoment } from './sv-time'

// The annex of the purchases from excluded subjects of the monthly VAT return (F-07, annex 5, casilla 66, columns A to M), "Manual de Anexos del
// Formulario de IVA F-07" version 14 (January 2025), public (transparencia.mh.gob.sv), p.27-31. Pure, like the others: the purchases of the month
// in, the file out, the same bytes for the same purchases. The amounts are the whole cents the record kept, never recomputed.
//
// The seller (the number of its document and its name) arrives OPENED by the runtime, which is the only place that opens it; here it goes into the
// two cells that carry it and nowhere else: a refusal names the purchase by id and never the seller. A cell of text drops what a spreadsheet would
// run as a formula (see `textCell`).
//
// Each row is a purchase of the month of its own day (column D "corresponde al dia, mes y ano del periodo que se esta declarando", p.28): unlike
// the annex 3 there is no window of periods before.

interface Row {
  readonly sort: readonly [string, string]
  readonly cells: readonly string[]
}

const NOT_CLASSIFIED = SvAnnex.ZERO

// The cause a problem of the record is reported under: the person's fix is different for each, and a month names one cause at a time
const SELLER_PROBLEMS: readonly string[] = [
  ExcludedSubjectProblems.SELLER_DOCUMENT_TYPE_INVALID,
  ExcludedSubjectProblems.SELLER_DOCUMENT_NUMBER_INVALID
]
const DOCUMENT_PROBLEMS: readonly string[] = [
  ExcludedSubjectProblems.SERIES_INVALID,
  ExcludedSubjectProblems.GENERATION_CODE_INVALID
]

const CLASSIFICATION_PROBLEMS: readonly string[] = [
  ExcludedSubjectProblems.OPERATION_TYPE_INVALID,
  ExcludedSubjectProblems.CLASSIFICATION_INVALID
]

interface Refused {
  seller: string[]
  document: string[]
  amounts: string[]
  classification: string[]
}

function rowOf(
  purchase: FiscalAnnexExcludedSubjectPurchase,
  classified: boolean,
  refused: Refused,
  counts: {
    withoutDocument: number
    invoicePending: number
    dateDiffers: number
    replacementPending: number
  }
): Row | null {
  const id = purchase.purchaseId
  // The two cells have ONE source: what the person typed on the record, or the invoice `14` accepted from it. Both at once is a record the
  // platform never makes (the invoice is refused when the record carries them), so it is refused here and not resolved by a guess
  const typed = purchase.documentSeries !== null || purchase.generationCode !== null
  const invoice = purchase.invoice
  if (typed && invoice.state !== FiscalAnnexInvoiceStates.NONE) {
    refused.document.push(id)
    return null
  }
  const fromInvoice = !typed && invoice.state === FiscalAnnexInvoiceStates.ACCEPTED
  if (fromInvoice && (invoice.seal === null || invoice.generationCode === null)) {
    refused.document.push(id)
    return null
  }
  // The seal in capitals, as the column asks (p.28): the one the authority gave is kept as it came and written here
  const documentSeries = fromInvoice
    ? (invoice.seal?.toUpperCase() ?? null)
    : purchase.documentSeries
  const generationCode = fromInvoice ? invoice.generationCode : purchase.generationCode
  const problems = excludedSubjectPurchaseProblems({
    purchasedOn: purchase.purchasedOn,
    sellerDocumentType: purchase.sellerDocumentType,
    sellerDocumentNumber: purchase.sellerDocumentNumber,
    documentSeries,
    generationCode,
    amountCents: purchase.amountCents,
    vatWithheldCents: purchase.vatWithheldCents,
    operationType: purchase.operationType,
    expenseClass: purchase.expenseClass,
    sector: purchase.sector,
    costType: purchase.costType
  }).filter(
    // Before February 2024 the four columns I to L hold "0": the classification of the record is not declared, so it is not judged. The day
    // is the month's own (the caller keeps the purchases of the month), so "in the future" is a fact of the day it was written, not of the file
    problem =>
      problem !== ExcludedSubjectProblems.PURCHASED_IN_THE_FUTURE &&
      (classified ||
        (problem !== ExcludedSubjectProblems.OPERATION_TYPE_INVALID &&
          problem !== ExcludedSubjectProblems.CLASSIFICATION_INVALID))
  )
  const name = textCell(purchase.sellerName)
  if (name === '' || problems.some(problem => SELLER_PROBLEMS.includes(problem))) {
    refused.seller.push(id)
    return null
  }
  // The seal and the code go together or none (the record's own rule): one without the other is a record that cannot be written
  const hasSeries = documentSeries !== null
  const hasCode = generationCode !== null
  if (hasSeries !== hasCode || problems.some(problem => DOCUMENT_PROBLEMS.includes(problem))) {
    refused.document.push(id)
    return null
  }
  if (problems.some(problem => CLASSIFICATION_PROBLEMS.includes(problem))) {
    refused.classification.push(id)
    return null
  }
  // The figures the column can hold (ten characters with the point, p.28) and the 13 % check
  if (
    !Number.isSafeInteger(purchase.amountCents) ||
    purchase.amountCents < 1 ||
    purchase.amountCents > ExcludedSubjectLimits.MAX_TOTAL_CENTS ||
    problems.length > 0
  ) {
    refused.amounts.push(id)
    return null
  }
  const series = hasSeries ? textCell(documentSeries ?? '') : ''
  const code = hasCode ? (generationCode ?? '').replaceAll('-', '').toUpperCase() : ''
  // Column D is the date of the document and the row is declared under `purchasedOn`; an invoice made on another day (in the time of El
  // Salvador) is counted, never moved to another month here
  if (
    fromInvoice &&
    invoice.issuedAt !== null &&
    salvadorMoment(invoice.issuedAt.toISOString()).date !== purchase.purchasedOn
  ) {
    counts.dateDiffers += 1
  }
  if (invoice.replacementPending === true) counts.replacementPending += 1
  if (!hasSeries) {
    if (invoice.state === FiscalAnnexInvoiceStates.PENDING) counts.invoicePending += 1
    else counts.withoutDocument += 1
  }
  return {
    sort: [purchase.purchasedOn, id],
    cells: [
      purchase.sellerDocumentType, // A tipo de documento del vendedor (1 NIT, 2 DUI, 3 otro)
      purchase.sellerDocumentNumber, // B número, sin guiones (ya validado: solo dígitos o letras y dígitos)
      name, // C nombre, razón social o denominación
      dateCell(purchase.purchasedOn), // D fecha de emisión
      series, // E sello de recepción del DTE
      code, // F código de generación, sin guiones
      annexMoney(purchase.amountCents), // G monto de la operación
      annexMoney(purchase.vatWithheldCents), // H retención del IVA (13 %), 0.00 si no hubo
      classified ? purchase.operationType : NOT_CLASSIFIED, // I tipo de operación
      classified ? purchase.expenseClass : NOT_CLASSIFIED, // J clasificación
      classified ? purchase.sector : NOT_CLASSIFIED, // K sector
      classified ? purchase.costType : NOT_CLASSIFIED, // L tipo de costo o gasto
      SvAnnex.NUMBER_EXCLUDED_SUBJECT // M número de anexo
    ]
  }
}

export function excludedSubjectAnnex(
  period: FiscalAnnexPeriod,
  purchases: readonly FiscalAnnexExcludedSubjectPurchase[]
): FiscalAnnexFile {
  const key = periodKey(period)
  const classified = key >= SvAnnex.PURCHASE_CLASSIFICATION_FROM
  const refused: Refused = { seller: [], document: [], amounts: [], classification: [] }
  const counts = { withoutDocument: 0, invoicePending: 0, dateDiffers: 0, replacementPending: 0 }
  const rows: Row[] = []
  for (const purchase of purchases) {
    if (purchase.purchasedOn.slice(0, 7) !== key) continue
    const row = rowOf(purchase, classified, refused, counts)
    if (row !== null) rows.push(row)
  }
  // One cause at a time, the seller first: the staff fixes it and asks again
  for (const [code, ids] of [
    [SvAnnexErrors.EXCLUDED_SELLER, refused.seller],
    [SvAnnexErrors.EXCLUDED_DOCUMENT, refused.document],
    [SvAnnexErrors.EXCLUDED_CLASSIFICATION, refused.classification],
    [SvAnnexErrors.EXCLUDED_AMOUNTS, refused.amounts]
  ] as const) {
    if (ids.length > 0) throw new FiscalAnnexError(code, [...ids].sort())
  }
  const compare = (a: Row, b: Row): number => {
    const left = a.sort.join('|')
    const right = b.sort.join('|')
    return left < right ? -1 : left > right ? 1 : 0
  }
  rows.sort(compare)
  const file = fileOf(
    SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES,
    period,
    rows.map(row => row.cells)
  )
  const notices: Record<string, number> = {
    ...(counts.withoutDocument === 0
      ? {}
      : { [FiscalAnnexNotices.EXCLUDED_SUBJECT_WITHOUT_DOCUMENT]: counts.withoutDocument }),
    ...(counts.invoicePending === 0
      ? {}
      : { [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_PENDING]: counts.invoicePending }),
    ...(counts.dateDiffers === 0
      ? {}
      : { [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_DATE_DIFFERS]: counts.dateDiffers }),
    ...(counts.replacementPending === 0
      ? {}
      : {
          [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_REPLACEMENT_PENDING]:
            counts.replacementPending
        })
  }
  return Object.keys(notices).length === 0 ? file : { ...file, notices }
}
