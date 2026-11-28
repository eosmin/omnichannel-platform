import type { CreateExcludedSubjectPurchaseInput } from '@platform/api-client'
import {
  createExcludedSubjectPurchaseSchema,
  excludedSubjectAmountOf,
  ExcludedSubjectLimits,
  ExcludedSubjectLineKinds,
  type ExcludedSubjectLineKind,
  FiscalAnnexLimits,
  FiscalAnnexScreen,
  isIsoDate,
  PurchaseLimits,
  singleLineText,
  withheldIncomeTaxOf
} from '@platform/core/domain'

import { centsOfDecimalText } from './money'

// The form of a purchase from an excluded subject (D20b). The codes (the seller's document type, the operation, the class of the expense,
// the sector, the type of cost) are the fiscal provider's catalogs: the form only checks their shape and the api says what is wrong in
// them. The income tax withheld is SHOWN, computed with the function of core that the api uses, and is never sent: the body has no field
// for it. Money is whole cents; a day is text and is compared as text.

export interface LineDraft {
  // Only to key the rows of the editor: never sent
  rowId: number
  description: string
  kind: ExcludedSubjectLineKind
  amount: string
}

export interface Draft {
  purchasedOn: string
  sellerDocumentType: string
  sellerDocumentNumber: string
  sellerName: string
  documentSeries: string
  generationCode: string
  // The 13 % of the VAT the buyer withheld, as typed; blank is none
  vatWithheld: string
  operationType: string
  expenseClass: string
  sector: string
  costType: string
  lines: LineDraft[]
}

// The day the clock reads in the zone of the tax country, from its parts: no instant is compared, only calendar text
export function dayInTaxZone(clock: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: FiscalAnnexScreen.DEFAULT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(clock)
  const read = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return `${read('year')}-${read('month')}-${read('day')}`
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

// The day after a day by the calendar, on the text alone (no zone, no instant)
export function dayAfter(day: string): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number)
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const length = month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 31)
  const pad = (value: number, width: number): string => String(value).padStart(width, '0')
  if (date < length) return `${pad(year, 4)}-${pad(month, 2)}-${pad(date + 1, 2)}`
  if (month < 12) return `${pad(year, 4)}-${pad(month + 1, 2)}-01`
  return `${pad(year + 1, 4)}-01-01`
}

// The latest day a purchase may carry: the day of the tax zone and the day of slack the api allows. The api reads its own clock in UTC, which
// is never behind the tax zone, so a day that passes here passes there.
export function latestPurchaseDay(clock: Date): string {
  let day = dayInTaxZone(clock)
  for (let step = 0; step < PurchaseLimits.FUTURE_DAYS; step += 1) day = dayAfter(day)
  return day
}

// The characters an amount can take as typed: its whole part, the point and two decimals
export const AMOUNT_INPUT_MAX_LENGTH =
  String(Math.floor(ExcludedSubjectLimits.MAX_TOTAL_CENTS / 100)).length + 3

let rowCounter = 0
export const emptyLine = (): LineDraft => {
  rowCounter += 1
  return { rowId: rowCounter, description: '', kind: ExcludedSubjectLineKinds.SERVICE, amount: '' }
}

export const emptyDraft = (clock: Date): Draft => ({
  purchasedOn: dayInTaxZone(clock),
  sellerDocumentType: '',
  sellerDocumentNumber: '',
  sellerName: '',
  documentSeries: '',
  generationCode: '',
  vatWithheld: '',
  operationType: '',
  expenseClass: '',
  sector: '',
  costType: '',
  lines: [emptyLine()]
})

// A key per attempt of the form: a retry of the same content after a lost answer is the same purchase (the api answers the first again)
export const newKey = (): string => crypto.randomUUID()

export const Fields = {
  PURCHASED_ON: 'purchasedOn',
  SELLER_DOCUMENT_TYPE: 'sellerDocumentType',
  SELLER_DOCUMENT_NUMBER: 'sellerDocumentNumber',
  SELLER_NAME: 'sellerName',
  DOCUMENT_SERIES: 'documentSeries',
  GENERATION_CODE: 'generationCode',
  VAT_WITHHELD: 'vatWithheld',
  OPERATION_TYPE: 'operationType',
  EXPENSE_CLASS: 'expenseClass',
  SECTOR: 'sector',
  COST_TYPE: 'costType',
  LINES: 'lines',
  LINE_DESCRIPTION: 'lineDescription',
  LINE_AMOUNT: 'lineAmount'
} as const
export type Field = (typeof Fields)[keyof typeof Fields]

// What is wrong, as a key of the texts (`problems.<code>`). A field of a line carries the index of the line.
export const ProblemCodes = {
  DATE: 'date',
  DATE_FUTURE: 'dateFuture',
  DATE_TOO_OLD: 'dateTooOld',
  CODE: 'code',
  DOCUMENT_NUMBER: 'documentNumber',
  NAME: 'name',
  SERIES_AND_CODE: 'seriesAndCode',
  SERIES: 'series',
  GENERATION_CODE: 'generationCode',
  AMOUNT: 'amount',
  VAT_AMOUNT: 'vatAmount',
  VAT_MORE_THAN_PAID: 'vatMoreThanPaid',
  NO_LINES: 'noLines',
  TOO_MANY_LINES: 'tooManyLines',
  DESCRIPTION: 'description',
  TOTAL_TOO_BIG: 'totalTooBig'
} as const
export type ProblemCode = (typeof ProblemCodes)[keyof typeof ProblemCodes]

export interface Problem {
  field: Field
  // The row of a line problem, else null
  line: number | null
  code: ProblemCode
}

const CODE = new RegExp(`^[0-9]{1,${PurchaseLimits.DOCUMENT_CODE_MAX_LENGTH}}$`)
const DOCUMENT_NUMBER = new RegExp(
  `^[A-Za-z0-9]{1,${ExcludedSubjectLimits.SELLER_DOCUMENT_MAX_LENGTH}}$`
)
const GENERATION_CODE = new RegExp(`^[A-Za-z0-9-]{1,${ExcludedSubjectLimits.CODE_MAX_LENGTH}}$`)
// The very rule of the api for a name or a concept: one line, no control or invisible character, within its length
const plainText = (value: string, max: number): boolean =>
  singleLineText(max, 1).safeParse(value).success

// An amount of a concept in whole cents; null when it is not one (a sign, zero, three decimals, more than a purchase can hold)
export const lineCentsOf = (text: string): number | null => {
  const cents = centsOfDecimalText(text, ExcludedSubjectLimits.MAX_TOTAL_CENTS)
  return cents !== null && cents >= 1 ? cents : null
}

// The VAT withheld in cents: blank is none; null when it is not an amount
export const vatCentsOf = (text: string): number | null => {
  if (text.trim() === '') return 0
  const cents = centsOfDecimalText(text, ExcludedSubjectLimits.MAX_TOTAL_CENTS)
  return cents !== null && cents >= 0 ? cents : null
}

// What the concepts that are well written add up to, and the income tax withheld on them: the figures the screen shows while the person types.
// A concept still being typed counts as nothing.
export function figuresOf(draft: Pick<Draft, 'lines'>): {
  totalCents: number
  incomeTaxCents: number
} {
  const lines = draft.lines.flatMap(line => {
    const amountCents = lineCentsOf(line.amount)
    return amountCents === null ? [] : [{ kind: line.kind, amountCents }]
  })
  return { totalCents: excludedSubjectAmountOf(lines), incomeTaxCents: withheldIncomeTaxOf(lines) }
}

// Every problem of the draft, in the order of the form (the first is where the focus goes). The rules that depend on the state of the data
// (a document that is already declared, the provider's own rules on the codes) are the api's.
export function problemsOf(draft: Draft, clock: Date): Problem[] {
  const found: Problem[] = []
  const add = (field: Field, code: ProblemCode, line: number | null = null): void => {
    found.push({ field, line, code })
  }
  const day = draft.purchasedOn.trim()
  if (!isIsoDate(day)) add(Fields.PURCHASED_ON, ProblemCodes.DATE)
  else if (day < `${FiscalAnnexLimits.FIRST_YEAR}-01-01`)
    add(Fields.PURCHASED_ON, ProblemCodes.DATE_TOO_OLD)
  else if (day > latestPurchaseDay(clock)) add(Fields.PURCHASED_ON, ProblemCodes.DATE_FUTURE)
  if (!CODE.test(draft.sellerDocumentType.trim()))
    add(Fields.SELLER_DOCUMENT_TYPE, ProblemCodes.CODE)
  if (!DOCUMENT_NUMBER.test(draft.sellerDocumentNumber.trim())) {
    add(Fields.SELLER_DOCUMENT_NUMBER, ProblemCodes.DOCUMENT_NUMBER)
  }
  if (!plainText(draft.sellerName, ExcludedSubjectLimits.SELLER_NAME_MAX_LENGTH)) {
    add(Fields.SELLER_NAME, ProblemCodes.NAME)
  }
  const series = draft.documentSeries.trim()
  const code = draft.generationCode.trim()
  if (series !== '' && !plainText(series, ExcludedSubjectLimits.SERIES_MAX_LENGTH)) {
    add(Fields.DOCUMENT_SERIES, ProblemCodes.SERIES)
  } else if (code !== '' && !GENERATION_CODE.test(code)) {
    add(Fields.GENERATION_CODE, ProblemCodes.GENERATION_CODE)
  } else if ((series === '') !== (code === '')) {
    add(
      series === '' ? Fields.DOCUMENT_SERIES : Fields.GENERATION_CODE,
      ProblemCodes.SERIES_AND_CODE
    )
  }
  for (const [field, value] of [
    [Fields.OPERATION_TYPE, draft.operationType],
    [Fields.EXPENSE_CLASS, draft.expenseClass],
    [Fields.SECTOR, draft.sector],
    [Fields.COST_TYPE, draft.costType]
  ] as const) {
    if (!CODE.test(value.trim())) add(field, ProblemCodes.CODE)
  }
  if (draft.lines.length === 0) add(Fields.LINES, ProblemCodes.NO_LINES)
  if (draft.lines.length > ExcludedSubjectLimits.MAX_LINES)
    add(Fields.LINES, ProblemCodes.TOO_MANY_LINES)
  draft.lines.forEach((line, index) => {
    if (!plainText(line.description, ExcludedSubjectLimits.DESCRIPTION_MAX_LENGTH)) {
      add(Fields.LINE_DESCRIPTION, ProblemCodes.DESCRIPTION, index)
    }
    if (lineCentsOf(line.amount) === null) add(Fields.LINE_AMOUNT, ProblemCodes.AMOUNT, index)
  })
  const { totalCents } = figuresOf(draft)
  const vat = vatCentsOf(draft.vatWithheld)
  if (vat === null) add(Fields.VAT_WITHHELD, ProblemCodes.VAT_AMOUNT)
  else if (vat > totalCents && found.every(problem => problem.field !== Fields.LINE_AMOUNT)) {
    add(Fields.VAT_WITHHELD, ProblemCodes.VAT_MORE_THAN_PAID)
  }
  // The sum of concepts that were each valid but together pass what the annex can declare
  const sum = draft.lines.reduce((total, line) => total + (lineCentsOf(line.amount) ?? 0), 0)
  if (sum > ExcludedSubjectLimits.MAX_TOTAL_CENTS) add(Fields.LINES, ProblemCodes.TOTAL_TOO_BIG)
  return found
}

// The body of the request; null when the draft is not valid. There is NO figure of the income tax in it.
export function bodyOf(
  draft: Draft,
  key: string,
  clock: Date
): CreateExcludedSubjectPurchaseInput | null {
  if (problemsOf(draft, clock).length > 0) return null
  const series = draft.documentSeries.trim()
  const code = draft.generationCode.trim()
  const body: CreateExcludedSubjectPurchaseInput = {
    idempotencyKey: key,
    purchasedOn: draft.purchasedOn.trim(),
    seller: {
      documentType: draft.sellerDocumentType.trim(),
      documentNumber: draft.sellerDocumentNumber.trim(),
      name: draft.sellerName.trim()
    },
    ...(series === '' ? {} : { documentSeries: series, generationCode: code }),
    vatWithheldCents: vatCentsOf(draft.vatWithheld) ?? 0,
    operationType: draft.operationType.trim(),
    expenseClass: draft.expenseClass.trim(),
    sector: draft.sector.trim(),
    costType: draft.costType.trim(),
    lines: draft.lines.map(line => ({
      description: line.description.trim(),
      kind: line.kind,
      amountCents: lineCentsOf(line.amount) ?? 0
    }))
  }
  // The schema of the api is the last check: a draft it would refuse is never sent
  return createExcludedSubjectPurchaseSchema.safeParse(body).success ? body : null
}
