import { FiscalAnnexInvoiceStates, FiscalAnnexNotices } from '@platform/core/domain'
import { FiscalAnnexError, type FiscalAnnexExcludedSubjectPurchase } from '@platform/fiscal/sdk'

import { svAnnexes } from './sv-annex-exporter'
import { SvAnnexErrors, SvAnnexIds } from './sv-constants'

const CODE = '0b7e1c2a-6f34-4d8e-9a51-3c2d7e8f9a10'
const PERIOD = { year: 2026, month: 11 }

const purchase = (
  extra: Partial<FiscalAnnexExcludedSubjectPurchase> = {}
): FiscalAnnexExcludedSubjectPurchase => ({
  purchaseId: 'p-001',
  purchasedOn: '2026-11-05',
  sellerDocumentType: '2',
  sellerDocumentNumber: '012345678',
  sellerName: 'Maria Lopez',
  documentSeries: '2026A1B2C3D4E5F60718293A4B5C6D7E8F901234',
  generationCode: CODE,
  invoice: {
    state: FiscalAnnexInvoiceStates.NONE,
    seal: null,
    generationCode: null,
    issuedAt: null
  },
  amountCents: 150000,
  vatWithheldCents: 19500,
  operationType: '1',
  expenseClass: '2',
  sector: '4',
  costType: '1',
  ...extra
})

const SEAL = '2026ZZ99YY88XX77WW66VV55UU44TT33SS22RR11'
const INVOICE_CODE = '9F8E7D6C-5B4A-4392-8190-A1B2C3D4E5F6'
const accepted = {
  state: FiscalAnnexInvoiceStates.ACCEPTED,
  seal: SEAL,
  generationCode: INVOICE_CODE,
  issuedAt: new Date('2026-11-05T18:00:00Z')
} as const
const bare = { documentSeries: null, generationCode: null } as const

const ID = SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES
const build = (purchases: readonly FiscalAnnexExcludedSubjectPurchase[], period = PERIOD) =>
  svAnnexes.buildExcludedSubjectPurchases?.(ID, period, purchases) ?? null
const rows = (
  purchases: readonly FiscalAnnexExcludedSubjectPurchase[],
  period = PERIOD
): string[][] =>
  (build(purchases, period)?.content ?? '')
    .split('\r\n')
    .filter(line => line !== '')
    .map(line => line.split(';'))
const refusal = (purchases: readonly FiscalAnnexExcludedSubjectPurchase[]): FiscalAnnexError => {
  try {
    build(purchases)
  } catch (error) {
    if (error instanceof FiscalAnnexError) return error
  }
  throw new Error('the annex was made')
}

describe('the annex of purchases from excluded subjects (annex 5, columns A to M)', () => {
  it('is declared by the provider and made from its own record, not from the documents or the receipts', () => {
    expect(svAnnexes.ids).toContain(ID)
    expect(svAnnexes.excludedSubjectIds).toEqual([ID])
    expect(svAnnexes.purchaseIds).not.toContain(ID)
    expect(svAnnexes.build(ID, PERIOD, [])).toBeNull()
    expect(svAnnexes.buildPurchases?.(ID, PERIOD, [])).toBeNull()
    expect(svAnnexes.buildExcludedSubjectPurchases?.(SvAnnexIds.PURCHASES, PERIOD, [])).toBeNull()
  })

  it('writes the thirteen columns of a purchase', () => {
    expect(rows([purchase()])).toEqual([
      [
        '2',
        '012345678',
        'Maria Lopez',
        '05/11/2026',
        '2026A1B2C3D4E5F60718293A4B5C6D7E8F901234',
        '0B7E1C2A6F344D8E9A513C2D7E8F9A10',
        '1500.00',
        '195.00',
        '1',
        '2',
        '4',
        '1',
        '5'
      ]
    ])
    expect(build([purchase()])?.filename).toBe(`f07-${ID}-2026-11.csv`)
  })

  it('writes the four "0" of the classification before February 2024 and the codes from then on', () => {
    const before = rows([purchase({ purchasedOn: '2024-01-31' })], { year: 2024, month: 1 })[0]
    expect(before?.slice(8, 12)).toEqual(['0', '0', '0', '0'])
    // The classification of the record is not judged for a period that does not declare it
    const odd = rows([purchase({ purchasedOn: '2024-01-10', operationType: '9' })], {
      year: 2024,
      month: 1
    })
    expect(odd).toHaveLength(1)
    const after = rows([purchase({ purchasedOn: '2024-02-01' })], { year: 2024, month: 2 })[0]
    expect(after?.slice(8, 12)).toEqual(['1', '2', '4', '1'])
    expect(() => build([purchase({ operationType: '9' })])).toThrow(FiscalAnnexError)
  })

  it('writes 0.00 when nothing was withheld and whole cents as text', () => {
    const [row] = rows([purchase({ amountCents: 5, vatWithheldCents: 0 })])
    expect(row?.slice(6, 8)).toEqual(['0.05', '0.00'])
    expect(rows([purchase({ amountCents: 999_999_999, vatWithheldCents: 0 })])[0]?.[6]).toBe(
      '9999999.99'
    )
  })

  it('only takes the purchases of the month by the day written', () => {
    expect(
      rows([
        purchase({ purchaseId: 'a', purchasedOn: '2026-10-31' }),
        purchase({ purchaseId: 'b', purchasedOn: '2026-11-01' }),
        purchase({ purchaseId: 'c', purchasedOn: '2026-12-01' })
      ])
    ).toHaveLength(1)
  })

  it('is the same file for the same purchases in any order, by day and then by id', () => {
    const a = purchase({ purchaseId: 'a', purchasedOn: '2026-11-09' })
    const b = purchase({ purchaseId: 'b', purchasedOn: '2026-11-02' })
    const c = purchase({ purchaseId: 'c', purchasedOn: '2026-11-02' })
    expect(build([a, b, c])?.content).toBe(build([c, a, b])?.content)
    expect(rows([a, b, c]).map(row => row[3])).toEqual(['02/11/2026', '02/11/2026', '09/11/2026'])
    expect(build([])?.content).toBe('')
  })

  it('never lets the name or the series become a formula or break the row', () => {
    const [row] = rows([
      purchase({ sellerName: '=HYPERLINK("x";"y")\n+@ Ana', documentSeries: '-1+2;3' })
    ])
    expect(row).toHaveLength(13)
    expect(row?.[2]).toBe('HYPERLINK( x y ) +@ Ana')
    expect(row?.[4]).toBe('1+2 3')
    for (const cell of row ?? []) expect(cell).not.toMatch(/^[=+\-@]/u)
  })

  it('counts the purchases that have no seal and no code yet and leaves those two cells empty', () => {
    const file = build([
      purchase({ purchaseId: 'a', documentSeries: null, generationCode: null }),
      purchase({ purchaseId: 'b', documentSeries: null, generationCode: null }),
      purchase({ purchaseId: 'c' })
    ])
    expect(file?.notices).toEqual({ [FiscalAnnexNotices.EXCLUDED_SUBJECT_WITHOUT_DOCUMENT]: 2 })
    const [first, , third] = rows([
      purchase({ purchaseId: 'a', documentSeries: null, generationCode: null }),
      purchase({ purchaseId: 'b', documentSeries: null, generationCode: null }),
      purchase({ purchaseId: 'c' })
    ])
    expect(first?.slice(4, 6)).toEqual(['', ''])
    expect(third?.[4]).not.toBe('')
    expect(build([purchase()])?.notices).toBeUndefined()
  })

  describe('refuses the month, by id and never by what the seller is', () => {
    it('a seller whose document or name the file cannot write', () => {
      for (const bad of [
        purchase({ purchaseId: 'x', sellerDocumentNumber: '12345' }),
        purchase({ purchaseId: 'x', sellerDocumentType: '7' }),
        purchase({ purchaseId: 'x', sellerName: '=+-@ ;' })
      ]) {
        const error = refusal([purchase({ purchaseId: 'ok' }), bad])
        expect(error.code).toBe(SvAnnexErrors.EXCLUDED_SELLER)
        expect(error.refs).toEqual(['x'])
        expect(JSON.stringify(error)).not.toContain(bad.sellerName)
        expect(JSON.stringify(error)).not.toContain(bad.sellerDocumentNumber)
        expect(error.message).toBe(SvAnnexErrors.EXCLUDED_SELLER)
      }
    })

    it('a seal without a code, a code without a seal, or a code that is not one', () => {
      for (const bad of [
        purchase({ purchaseId: 'x', generationCode: null }),
        purchase({ purchaseId: 'x', documentSeries: null }),
        purchase({ purchaseId: 'x', generationCode: 'not-a-code' }),
        purchase({ purchaseId: 'x', documentSeries: '  ' })
      ]) {
        const error = refusal([bad])
        expect(error.code).toBe(SvAnnexErrors.EXCLUDED_DOCUMENT)
        expect(error.refs).toEqual(['x'])
      }
    })

    it('an amount the column cannot hold or a VAT withheld that is not 13 % within a cent', () => {
      for (const bad of [
        purchase({ purchaseId: 'x', amountCents: 0, vatWithheldCents: 0 }),
        purchase({ purchaseId: 'x', amountCents: 1_000_000_000 }),
        purchase({ purchaseId: 'x', amountCents: 10.5 }),
        purchase({ purchaseId: 'x', vatWithheldCents: 19_502 })
      ]) {
        expect(refusal([bad]).code).toBe(SvAnnexErrors.EXCLUDED_AMOUNTS)
      }
      expect(rows([purchase({ vatWithheldCents: 19_501 })])).toHaveLength(1)
    })

    it('a classification the loader does not take, apart from the amounts, and none before 2024-02', () => {
      for (const bad of [
        purchase({ purchaseId: 'x', operationType: '9' }),
        purchase({ purchaseId: 'x', sector: '7' }),
        purchase({ purchaseId: 'x', expenseClass: '1', sector: '2', costType: '1' })
      ]) {
        const error = refusal([bad])
        expect(error.code).toBe(SvAnnexErrors.EXCLUDED_CLASSIFICATION)
        expect(error.refs).toEqual(['x'])
      }
    })

    it('one cause at a time (the seller first) and every id of it, sorted', () => {
      const error = refusal([
        purchase({ purchaseId: 'b', amountCents: 0 }),
        purchase({ purchaseId: 'z', sellerDocumentNumber: '1' }),
        purchase({ purchaseId: 'a', sellerDocumentNumber: '2' }),
        purchase({ purchaseId: 'c', generationCode: null })
      ])
      expect(error.code).toBe(SvAnnexErrors.EXCLUDED_SELLER)
      expect(error.refs).toEqual(['a', 'z'])
    })

    it('a purchase of another month is not judged', () => {
      expect(
        rows([
          purchase({ purchaseId: 'x', purchasedOn: '2026-10-05', sellerDocumentNumber: '1' }),
          purchase()
        ])
      ).toHaveLength(1)
    })
  })

  describe('the seal and the code from the invoice 14 accepted (columns E and F)', () => {
    it('writes the seal in E and the code, with no dashes, in F: the two values are different so a swap shows', () => {
      const [row] = rows([purchase({ ...bare, invoice: accepted })])
      expect(row?.[4]).toBe(SEAL)
      expect(row?.[5]).toBe('9F8E7D6C5B4A4392 8190A1B2C3D4E5F6'.replace(' ', ''))
      expect(build([purchase({ ...bare, invoice: accepted })])?.notices).toBeUndefined()
    })

    it('takes what the person typed when there is no invoice, and refuses a record with both sources, by id', () => {
      expect(rows([purchase()])[0]?.[4]).toBe('2026A1B2C3D4E5F60718293A4B5C6D7E8F901234')
      for (const state of [FiscalAnnexInvoiceStates.ACCEPTED, FiscalAnnexInvoiceStates.PENDING]) {
        const error = refusal([purchase({ invoice: { ...accepted, state } })])
        expect(error.code).toBe(SvAnnexErrors.EXCLUDED_DOCUMENT)
        expect(error.refs).toEqual(['p-001'])
      }
    })

    it('counts an invoice that is not final apart and leaves the two cells empty, never the ones of a document in flight', () => {
      const pending = {
        state: FiscalAnnexInvoiceStates.PENDING,
        seal: SEAL,
        generationCode: INVOICE_CODE,
        issuedAt: null
      } as const
      const purchases = [
        purchase({ purchaseId: 'a', ...bare, invoice: pending }),
        purchase({ purchaseId: 'b', ...bare }),
        purchase({ purchaseId: 'c', ...bare, invoice: accepted })
      ]
      expect(build(purchases)?.notices).toEqual({
        [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_PENDING]: 1,
        [FiscalAnnexNotices.EXCLUDED_SUBJECT_WITHOUT_DOCUMENT]: 1
      })
      const [a, b, c] = rows(purchases)
      expect(a?.slice(4, 6)).toEqual(['', ''])
      expect(b?.slice(4, 6)).toEqual(['', ''])
      expect(c?.[4]).toBe(SEAL)
    })

    it('writes the seal in capitals, whatever case the authority kept it in', () => {
      const [row] = rows([
        purchase({ ...bare, invoice: { ...accepted, seal: SEAL.toLowerCase() } })
      ])
      expect(row?.[4]).toBe(SEAL)
    })

    it('counts the invoice made on another day (in El Salvador) than the purchase, and only when the invoice is the source', () => {
      // 2026-11-06T03:00Z is still the 5th in El Salvador (UTC-6); 05:59Z too, 06:00Z is the 6th
      const issued = (iso: string) => ({ ...accepted, issuedAt: new Date(iso) })
      const notices = (invoice: typeof accepted, extra = {}) =>
        build([purchase({ ...bare, invoice, ...extra })])?.notices
      expect(notices(issued('2026-11-06T05:59:59Z'))).toBeUndefined()
      expect(notices(issued('2026-11-06T06:00:00Z'))).toEqual({
        [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_DATE_DIFFERS]: 1
      })
      expect(notices(issued('2026-11-05T00:00:00Z'))).toEqual({
        [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_DATE_DIFFERS]: 1
      })
      // The file still declares the row under the day of the purchase
      expect(rows([purchase({ ...bare, invoice: issued('2026-11-20T12:00:00Z') })])[0]?.[3]).toBe(
        '05/11/2026'
      )
      // A typed seal never counts: there is no invoice to compare with
      expect(build([purchase()])?.notices).toBeUndefined()
      // An invoice with no instant is not guessed
      expect(notices({ ...accepted, issuedAt: null } as never)).toBeUndefined()
    })

    it('declares the seal and the code of the original while its substitute made first waits, and counts the record apart', () => {
      const pending = { ...accepted, replacementPending: true }
      const made = build([purchase({ ...bare, invoice: pending })])
      // The row is the original's: the same cells as an invoice with no substitute
      expect(rows([purchase({ ...bare, invoice: pending })])).toEqual(
        rows([purchase({ ...bare, invoice: accepted })])
      )
      expect(made?.notices).toEqual({
        [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_REPLACEMENT_PENDING]: 1
      })
      // Two records count two; a record with no substitute adds nothing; the month is never refused for it
      expect(
        build([
          purchase({ ...bare, invoice: pending }),
          purchase({ ...bare, purchaseId: 'p-002', invoice: pending }),
          purchase({ ...bare, purchaseId: 'p-003', invoice: accepted })
        ])?.notices
      ).toEqual({ [FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_REPLACEMENT_PENDING]: 2 })
    })

    it('refuses the month when the accepted invoice has no readable seal or code, or a code that is not one', () => {
      for (const invoice of [
        { ...accepted, seal: null },
        { ...accepted, generationCode: null },
        { ...accepted, generationCode: 'not-a-code' }
      ]) {
        expect(refusal([purchase({ ...bare, invoice })]).code).toBe(SvAnnexErrors.EXCLUDED_DOCUMENT)
      }
    })

    it('reads the reference from the document: the seal of providerData and the stable code, nothing else', () => {
      const reference = svAnnexes.excludedSubjectInvoiceReference?.bind(svAnnexes)
      const uuid = '9f8e7d6c-5b4a-4392-8190-a1b2c3d4e5f6'
      const data = {
        receptionSeal: ` ${SEAL} `,
        signedDocument: 'SELLER-DATA',
        generationCode: INVOICE_CODE
      }
      const read = reference?.(data, uuid)
      expect(read).toEqual({ seal: SEAL, generationCode: INVOICE_CODE })
      expect(JSON.stringify(read)).not.toContain('SELLER-DATA')
      expect(
        reference?.({ receptionSeal: SEAL, generationCode: CODE }, uuid)?.generationCode
      ).toBeNull()
      expect(reference?.(null, uuid)).toEqual({ seal: null, generationCode: INVOICE_CODE })
      expect(reference?.({ receptionSeal: 7 }, uuid)?.seal).toBeNull()
    })
  })
})
