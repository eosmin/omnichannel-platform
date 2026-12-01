import { DsrSellerDecisionReasons } from '@platform/core/domain'

import { dsrSellerChoiceOf, dsrSellerReasonOf, dsrSellerReasonsFor } from './dsr-seller-reason'
import { DsrSellerDecisions } from './use-dsr-seller'

jest.mock('../api', () => ({ apiClient: { marker: 'client' } }))

describe('the reasons a decision on the request of a seller takes (reason x action)', () => {
  it('takes a reason only from the list of its own action', () => {
    expect(
      dsrSellerChoiceOf(DsrSellerDecisionReasons.IDENTITY_VERIFIED, DsrSellerDecisions.REJECT)
    ).toBeUndefined()
    expect(
      dsrSellerChoiceOf(DsrSellerDecisionReasons.REQUEST_WITHDRAWN, DsrSellerDecisions.APPROVE)
    ).toBeUndefined()
    expect(
      dsrSellerChoiceOf(DsrSellerDecisionReasons.IDENTITY_VERIFIED, DsrSellerDecisions.APPROVE)
    ).toBe(DsrSellerDecisionReasons.IDENTITY_VERIFIED)
    expect(
      dsrSellerChoiceOf(DsrSellerDecisionReasons.REQUEST_WITHDRAWN, DsrSellerDecisions.REJECT)
    ).toBe(DsrSellerDecisionReasons.REQUEST_WITHDRAWN)
    expect(dsrSellerChoiceOf('free text', DsrSellerDecisions.CLOSE)).toBeUndefined()
  })

  it('still reads any reason of the closed list to show a stored request', () => {
    expect(dsrSellerReasonOf(DsrSellerDecisionReasons.IDENTITY_VERIFIED)).toBe(
      DsrSellerDecisionReasons.IDENTITY_VERIFIED
    )
    expect(dsrSellerReasonOf('free text')).toBeUndefined()
  })

  it('draws one reason to approve, five to reject and six to close', () => {
    expect(dsrSellerReasonsFor(DsrSellerDecisions.APPROVE)).toHaveLength(1)
    expect(dsrSellerReasonsFor(DsrSellerDecisions.REJECT)).toHaveLength(5)
    expect(dsrSellerReasonsFor(DsrSellerDecisions.CLOSE)).toHaveLength(6)
  })
})
