import { ApiError } from '@platform/api-client'
import {
  completeReceiptDocumentSchema,
  PURCHASE_RECTIFICATION_REASONS,
  PurchaseAnnexExclusions,
  PurchaseConflicts
} from '@platform/core/domain'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { exportedMonthsOf, monthOf, rectificationReasonOf } from './purchase-rectification'

const conflict = (metadata: Record<string, unknown>, status = 409): ApiError =>
  new ApiError(status, 'resource_conflict', 'x', null, metadata)

describe('exportedMonthsOf', () => {
  it('reads the months of the refusal, sorted', () => {
    const error = conflict({
      conflict: PurchaseConflicts.DOCUMENT_EXPORTED,
      months: ['2027-02', '2027-01']
    })
    expect(exportedMonthsOf(error)).toEqual(['2027-01', '2027-02'])
  })

  it('is null for any other refusal, status or shape', () => {
    expect(exportedMonthsOf(new Error('x'))).toBeNull()
    expect(exportedMonthsOf(conflict({ conflict: 'other', months: ['2027-01'] }))).toBeNull()
    expect(
      exportedMonthsOf(
        conflict({ conflict: PurchaseConflicts.DOCUMENT_EXPORTED, months: ['2027-01'] }, 400)
      )
    ).toBeNull()
    for (const months of [undefined, [], ['2027-13'], ['2027-1'], [3], 'x']) {
      expect(
        exportedMonthsOf(conflict({ conflict: PurchaseConflicts.DOCUMENT_EXPORTED, months }))
      ).toBeNull()
    }
  })
})

describe('rectificationReasonOf', () => {
  it('knows every reason of the closed list and nothing else', () => {
    for (const reason of PURCHASE_RECTIFICATION_REASONS) {
      expect(rectificationReasonOf(reason)).toBe(reason)
    }
    expect(rectificationReasonOf('')).toBeUndefined()
    expect(rectificationReasonOf('free text')).toBeUndefined()
  })

  it('has a text in both languages for every reason of the list', () => {
    for (const messages of [en, es]) {
      const texts = messages.finance.purchases.document.rectify.reasons as Record<string, string>
      expect(Object.keys(texts).sort()).toEqual([...PURCHASE_RECTIFICATION_REASONS].sort())
      for (const reason of PURCHASE_RECTIFICATION_REASONS) {
        expect(texts[reason]).toBeTruthy()
      }
    }
  })

  it('is the reason that the schema of the api accepts', () => {
    for (const reason of PURCHASE_RECTIFICATION_REASONS) {
      const parsed = completeReceiptDocumentSchema.safeParse({
        annexExclusion: PurchaseAnnexExclusions.NOT_DEDUCTIBLE,
        rectification: { reason }
      })
      expect(parsed.success).toBe(true)
    }
  })
})

describe('monthOf', () => {
  it('splits the year and the month', () => {
    expect(monthOf('2027-02')).toEqual({ year: 2027, month: 2 })
  })
})
