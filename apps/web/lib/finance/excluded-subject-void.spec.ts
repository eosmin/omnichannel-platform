import { ApiError } from '@platform/api-client'
import {
  EXCLUDED_SUBJECT_VOID_REASONS,
  ExcludedSubjectConflicts,
  ExcludedSubjectVoidReasons,
  PURCHASE_RECTIFICATION_REASONS
} from '@platform/core/domain'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { recordExportedMonthsOf, voidReasonOf } from './excluded-subject-void'

describe('the reasons to void a record of a purchase from an excluded subject', () => {
  it('are the ones of the core, one by one, and nothing else', () => {
    for (const reason of EXCLUDED_SUBJECT_VOID_REASONS) expect(voidReasonOf(reason)).toBe(reason)
    expect(voidReasonOf('')).toBeUndefined()
    expect(voidReasonOf('free text')).toBeUndefined()
    expect(voidReasonOf('Correction')).toBeUndefined()
  })

  it.each([
    ['es', es],
    ['en', en]
  ])(
    'have a text in %s for each reason, the rescission included, and for each conflict',
    (_, messages) => {
      const screen = messages.finance.purchases.excludedSubject
      expect(Object.keys(screen.void.reasons).sort()).toEqual(
        [...EXCLUDED_SUBJECT_VOID_REASONS].sort()
      )
      expect(screen.void.reasons[ExcludedSubjectVoidReasons.OPERATION_RESCINDED]).toBeTruthy()
      expect(Object.keys(screen.void.rectify.reasons).sort()).toEqual(
        [...PURCHASE_RECTIFICATION_REASONS].sort()
      )
      for (const conflict of Object.values(ExcludedSubjectConflicts)) {
        expect(Object.keys(screen.conflicts)).toContain(conflict)
      }
    }
  )
})

describe('the months of the refusal of a record that an export held', () => {
  const refusal = (status: number, details: Record<string, unknown>): ApiError =>
    new ApiError(status, 'resource_conflict', 'conflict', null, details)

  it('are read from that refusal only, sorted', () => {
    const conflict = ExcludedSubjectConflicts.RECORD_EXPORTED
    expect(
      recordExportedMonthsOf(refusal(409, { conflict, months: ['2027-02', '2027-01'] }))
    ).toEqual(['2027-01', '2027-02'])
    expect(
      recordExportedMonthsOf(
        refusal(409, { conflict: ExcludedSubjectConflicts.HAS_LIVE_INVOICE, months: ['2027-01'] })
      )
    ).toBeNull()
    expect(recordExportedMonthsOf(refusal(403, { conflict, months: ['2027-01'] }))).toBeNull()
    expect(recordExportedMonthsOf(refusal(409, { conflict, months: [] }))).toBeNull()
    expect(recordExportedMonthsOf(new Error('x'))).toBeNull()
  })
})
