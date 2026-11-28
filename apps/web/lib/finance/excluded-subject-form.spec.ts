import { ExcludedSubjectLimits, ExcludedSubjectLineKinds } from '@platform/core/domain'

import {
  AMOUNT_INPUT_MAX_LENGTH,
  bodyOf,
  dayAfter,
  dayInTaxZone,
  type Draft,
  emptyDraft,
  emptyLine,
  Fields,
  figuresOf,
  latestPurchaseDay,
  problemsOf,
  ProblemCodes,
  vatCentsOf
} from './excluded-subject-form'

const KEY = ['test', 'attempt', 'one'].join('-')

// 2026-11-28 at 03:00 UTC is still the 27th in the tax zone (UTC-6)
const CLOCK = new Date('2026-11-28T03:00:00Z')

const valid = (): Draft => ({
  ...emptyDraft(CLOCK),
  purchasedOn: '2026-11-20',
  sellerDocumentType: '13',
  sellerDocumentNumber: '123456789',
  sellerName: 'Juan Perez',
  operationType: '1',
  expenseClass: '2',
  sector: '3',
  costType: '4',
  lines: [
    {
      ...emptyLine(),
      description: 'Work',
      kind: ExcludedSubjectLineKinds.SERVICE,
      amount: '100.00'
    }
  ]
})

const fieldsOf = (draft: Draft): string[] => problemsOf(draft, CLOCK).map(problem => problem.field)

describe('days', () => {
  it('reads the day of the tax zone, not of the machine', () => {
    expect(dayInTaxZone(CLOCK)).toBe('2026-11-27')
    expect(emptyDraft(CLOCK).purchasedOn).toBe('2026-11-27')
  })

  it('adds a day on the text, across months, years and leap days', () => {
    expect(dayAfter('2026-11-27')).toBe('2026-11-28')
    expect(dayAfter('2026-11-30')).toBe('2026-12-01')
    expect(dayAfter('2026-12-31')).toBe('2027-01-01')
    expect(dayAfter('2028-02-28')).toBe('2028-02-29')
    expect(dayAfter('2028-02-29')).toBe('2028-03-01')
    expect(dayAfter('2027-02-28')).toBe('2027-03-01')
    expect(dayAfter('2100-02-28')).toBe('2100-03-01')
  })

  it('allows the day of slack the api allows, and no more', () => {
    expect(latestPurchaseDay(CLOCK)).toBe('2026-11-28')
    expect(problemsOf({ ...valid(), purchasedOn: '2026-11-28' }, CLOCK)).toEqual([])
    expect(problemsOf({ ...valid(), purchasedOn: '2026-11-29' }, CLOCK)[0]?.code).toBe(
      ProblemCodes.DATE_FUTURE
    )
  })
})

describe('the figures shown', () => {
  it('withholds ten per cent of the services only, in whole cents', () => {
    const lines = [
      { ...emptyLine(), amount: '100.00', kind: ExcludedSubjectLineKinds.SERVICE },
      { ...emptyLine(), amount: '50.00', kind: ExcludedSubjectLineKinds.GOODS }
    ]
    expect(figuresOf({ lines })).toEqual({ totalCents: 15000, incomeTaxCents: 1000 })
  })

  it('rounds half up on the sum of the services, not concept by concept', () => {
    const lines = [
      { ...emptyLine(), amount: '0.05', kind: ExcludedSubjectLineKinds.SERVICE },
      { ...emptyLine(), amount: '0.05', kind: ExcludedSubjectLineKinds.SERVICE }
    ]
    // 10 cents of services: 1 cent; concept by concept it would be 0.5 + 0.5
    expect(figuresOf({ lines }).incomeTaxCents).toBe(1)
    expect(
      figuresOf({
        lines: [{ ...emptyLine(), amount: '0.05', kind: ExcludedSubjectLineKinds.SERVICE }]
      }).incomeTaxCents
    ).toBe(1)
  })

  it('counts a concept still being typed as nothing', () => {
    expect(figuresOf({ lines: [{ ...emptyLine(), amount: '12.' }] })).toEqual({
      totalCents: 0,
      incomeTaxCents: 0
    })
  })

  it('reads the VAT withheld: blank is none, a bad amount is null', () => {
    expect(vatCentsOf('')).toBe(0)
    expect(vatCentsOf('13,00')).toBe(1300)
    expect(vatCentsOf('-1')).toBeNull()
    expect(vatCentsOf('1.234')).toBeNull()
  })
})

describe('problemsOf', () => {
  it('has none for a valid draft', () => {
    expect(problemsOf(valid(), CLOCK)).toEqual([])
  })

  it('names the field of each shape that is wrong, in the order of the form', () => {
    const draft: Draft = {
      ...valid(),
      purchasedOn: '2026-02-30',
      sellerDocumentType: 'x',
      sellerDocumentNumber: '12-34',
      sellerName: '  ',
      operationType: '',
      lines: [{ ...emptyLine(), description: '', amount: '0' }]
    }
    expect(fieldsOf(draft)).toEqual([
      Fields.PURCHASED_ON,
      Fields.SELLER_DOCUMENT_TYPE,
      Fields.SELLER_DOCUMENT_NUMBER,
      Fields.SELLER_NAME,
      Fields.OPERATION_TYPE,
      Fields.LINE_DESCRIPTION,
      Fields.LINE_AMOUNT
    ])
  })

  it('refuses a year before the first one of the annexes', () => {
    expect(problemsOf({ ...valid(), purchasedOn: '2010-01-01' }, CLOCK)[0]?.code).toBe(
      ProblemCodes.DATE_TOO_OLD
    )
  })

  it('refuses a name with a line break or an invisible character', () => {
    expect(fieldsOf({ ...valid(), sellerName: 'Juan\nPerez' })).toEqual([Fields.SELLER_NAME])
    expect(fieldsOf({ ...valid(), sellerName: 'Juan​Perez' })).toEqual([Fields.SELLER_NAME])
  })

  it('wants the series and the code together or none', () => {
    expect(problemsOf({ ...valid(), documentSeries: 'S1' }, CLOCK)).toEqual([
      { field: Fields.GENERATION_CODE, line: null, code: ProblemCodes.SERIES_AND_CODE }
    ])
    expect(problemsOf({ ...valid(), generationCode: 'ABC-1' }, CLOCK)).toEqual([
      { field: Fields.DOCUMENT_SERIES, line: null, code: ProblemCodes.SERIES_AND_CODE }
    ])
    expect(
      problemsOf({ ...valid(), documentSeries: 'S1', generationCode: 'ABC-1' }, CLOCK)
    ).toEqual([])
    expect(fieldsOf({ ...valid(), documentSeries: 'S1', generationCode: 'a b' })).toEqual([
      Fields.GENERATION_CODE
    ])
  })

  it('checks the VAT withheld against what was paid', () => {
    expect(fieldsOf({ ...valid(), vatWithheld: '100.01' })).toEqual([Fields.VAT_WITHHELD])
    expect(fieldsOf({ ...valid(), vatWithheld: '100.00' })).toEqual([])
    expect(problemsOf({ ...valid(), vatWithheld: 'abc' }, CLOCK)).toEqual([
      { field: Fields.VAT_WITHHELD, line: null, code: ProblemCodes.VAT_AMOUNT }
    ])
  })

  it('refuses no concept, too many, and a sum the annex cannot declare', () => {
    expect(fieldsOf({ ...valid(), lines: [] })).toEqual([Fields.LINES])
    const many = Array.from({ length: ExcludedSubjectLimits.MAX_LINES + 1 }, () => ({
      ...emptyLine(),
      description: 'x',
      amount: '1'
    }))
    expect(problemsOf({ ...valid(), lines: many }, CLOCK).map(problem => problem.code)).toEqual([
      ProblemCodes.TOO_MANY_LINES
    ])
    const big = ['6000000.00', '5000000.00'].map(amount => ({
      ...emptyLine(),
      description: 'x',
      amount
    }))
    expect(problemsOf({ ...valid(), lines: big }, CLOCK).map(problem => problem.code)).toEqual([
      ProblemCodes.TOTAL_TOO_BIG
    ])
  })
})

describe('bodyOf', () => {
  it('limits what is typed in an amount to what a purchase can hold', () => {
    expect(AMOUNT_INPUT_MAX_LENGTH).toBe('9999999.99'.length)
  })

  it('is null for a draft with a problem', () => {
    expect(bodyOf({ ...valid(), sellerName: '' }, KEY, CLOCK)).toBeNull()
  })

  it('has the amounts in cents, the VAT withheld, and no income tax', () => {
    const body = bodyOf({ ...valid(), vatWithheld: '13.00' }, KEY, CLOCK)
    expect(body).toEqual({
      idempotencyKey: KEY,
      purchasedOn: '2026-11-20',
      seller: { documentType: '13', documentNumber: '123456789', name: 'Juan Perez' },
      vatWithheldCents: 1300,
      operationType: '1',
      expenseClass: '2',
      sector: '3',
      costType: '4',
      lines: [{ description: 'Work', kind: 'service', amountCents: 10000 }]
    })
    expect(JSON.stringify(body)).not.toMatch(/incomeTax/i)
  })

  it('carries the series and the code together when both are written', () => {
    const body = bodyOf(
      { ...valid(), documentSeries: ' S1 ', generationCode: ' ABC-1 ' },
      KEY,
      CLOCK
    )
    expect(body?.documentSeries).toBe('S1')
    expect(body?.generationCode).toBe('ABC-1')
  })
})
