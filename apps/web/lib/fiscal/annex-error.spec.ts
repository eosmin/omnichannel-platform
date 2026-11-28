import { ApiError } from '@platform/api-client'
import { FiscalAnnexRefusals, FiscalConflictReasons } from '@platform/core/domain'

import { AnnexSaveError, annexFailureOf, AnnexFailureKinds } from './annex-error'

const conflict = (metadata: Record<string, unknown>): ApiError =>
  new ApiError(409, 'CONFLICT', 'x', 'c-1', metadata)

describe('the failure of an annex', () => {
  it('reads a refusal with its code, its count and the first ids', () => {
    expect(
      annexFailureOf(
        conflict({
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code: FiscalAnnexRefusals.PURCHASE_DOCUMENT_MISSING,
          count: 3,
          ids: ['r1', 'r2', 7, 'r3']
        })
      )
    ).toEqual({
      kind: AnnexFailureKinds.REFUSED,
      code: FiscalAnnexRefusals.PURCHASE_DOCUMENT_MISSING,
      count: 3,
      ids: ['r1', 'r2', 'r3']
    })
  })

  it('keeps a refusal of an unknown code as a refusal, told in general terms', () => {
    expect(
      annexFailureOf(
        conflict({ reason: FiscalConflictReasons.ANNEX_REFUSED, code: 'other', count: 'many' })
      )
    ).toEqual({ kind: AnnexFailureKinds.REFUSED, code: null, count: null, ids: [] })
  })

  it('cuts a list of ids that is too long', () => {
    const ids = Array.from({ length: 500 }, (_, index) => `r${String(index)}`)
    const failure = annexFailureOf(
      conflict({ reason: FiscalConflictReasons.ANNEX_REFUSED, code: 'x', count: 500, ids })
    )
    expect(failure.kind === AnnexFailureKinds.REFUSED && failure.ids.length).toBe(20)
  })

  it('tells the other conflicts, the lack of permission and the missing annex apart', () => {
    expect(annexFailureOf(conflict({ reason: FiscalConflictReasons.ANNEX_IN_PROGRESS })).kind).toBe(
      AnnexFailureKinds.IN_PROGRESS
    )
    expect(
      annexFailureOf(conflict({ reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED })).kind
    ).toBe(AnnexFailureKinds.SOURCE_CHANGED)
    expect(annexFailureOf(new ApiError(403, 'PERMISSION_DENIED', 'x')).kind).toBe(
      AnnexFailureKinds.FORBIDDEN
    )
    expect(annexFailureOf(new ApiError(404, 'NOT_FOUND', 'x')).kind).toBe(
      AnnexFailureKinds.NOT_FOUND
    )
    expect(annexFailureOf(conflict({ reason: 'something_else' })).kind).toBe(
      AnnexFailureKinds.OTHER
    )
    expect(annexFailureOf(new AnnexSaveError()).kind).toBe(AnnexFailureKinds.SAVE_FAILED)
    expect(annexFailureOf(new Error('x')).kind).toBe(AnnexFailureKinds.OTHER)
  })
})
