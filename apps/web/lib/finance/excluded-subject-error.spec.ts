import { ApiError } from '@platform/api-client'
import { ExcludedSubjectConflicts, ExcludedSubjectProblems } from '@platform/core/domain'

import { excludedSubjectRefusalOf, PROBLEM_FIELDS } from './excluded-subject-error'
import { Fields } from './excluded-subject-form'

const error = (metadata: Record<string, unknown>): ApiError =>
  new ApiError(400, 'VALIDATION_INVALID_INPUT', 'x', null, metadata)

describe('excludedSubjectRefusalOf', () => {
  it('names the conflict, with no field', () => {
    expect(
      excludedSubjectRefusalOf(error({ conflict: ExcludedSubjectConflicts.GENERATION_CODE_IN_USE }))
    ).toEqual({ key: 'conflicts.excluded_subject_generation_code_in_use', field: null })
    expect(
      excludedSubjectRefusalOf(error({ conflict: ExcludedSubjectConflicts.KEY_REUSED }))?.key
    ).toBe('conflicts.excluded_subject_key_reused')
  })

  it('points a rule of the provider at its field', () => {
    expect(
      excludedSubjectRefusalOf(
        error({ problems: [ExcludedSubjectProblems.SELLER_DOCUMENT_NUMBER_INVALID] })
      )
    ).toEqual({
      key: 'rules.seller_document_number_invalid',
      field: Fields.SELLER_DOCUMENT_NUMBER
    })
  })

  it('has a field for every problem the api can name', () => {
    expect(Object.keys(PROBLEM_FIELDS).sort()).toEqual(
      Object.values(ExcludedSubjectProblems).sort()
    )
  })

  it('is null for what it does not know', () => {
    expect(excludedSubjectRefusalOf(error({ conflict: 'other' }))).toBeNull()
    expect(excludedSubjectRefusalOf(error({ problems: ['nope', 3] }))).toBeNull()
    expect(excludedSubjectRefusalOf(new Error('x'))).toBeNull()
  })
})
