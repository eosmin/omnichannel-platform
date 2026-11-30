import {
  SurplusApproveReasons,
  SurplusDecisionReason,
  SurplusRejectReasons,
  surplusOf
} from './cod-surplus'

describe('surplusOf', () => {
  it('holds the WHOLE surplus when it is over the cap, and nothing at or under it', () => {
    expect(surplusOf({ reportedCents: 2600, expectedCents: 2102 }, 0)).toBe(498)
    expect(surplusOf({ reportedCents: 2600, expectedCents: 2102 }, 497)).toBe(498)
    expect(surplusOf({ reportedCents: 2600, expectedCents: 2102 }, 498)).toBe(0)
    expect(surplusOf({ reportedCents: 2600, expectedCents: 2102 }, 1000)).toBe(0)
  })

  it('holds nothing for an exact or a short line, or when no amount was expected', () => {
    expect(surplusOf({ reportedCents: 2102, expectedCents: 2102 }, 0)).toBe(0)
    expect(surplusOf({ reportedCents: 1900, expectedCents: 2102 }, 0)).toBe(0)
    expect(surplusOf({ reportedCents: 2600, expectedCents: null }, 0)).toBe(0)
  })

  it('a guide that was already paid in full (expected 0) holds all that is reported', () => {
    expect(surplusOf({ reportedCents: 300, expectedCents: 0 }, 0)).toBe(300)
  })
})

describe('the reasons of a decision', () => {
  it('approve and reject have reasons of their own and the system reason is in neither', () => {
    expect(SurplusApproveReasons).not.toContain(SurplusDecisionReason.CARRIER_ERROR)
    expect(SurplusRejectReasons).not.toContain(SurplusDecisionReason.CARRIER_CONFIRMED)
    expect(SurplusApproveReasons).not.toContain(SurplusDecisionReason.REMITTANCE_VOIDED)
    expect(SurplusRejectReasons).not.toContain(SurplusDecisionReason.REMITTANCE_VOIDED)
  })
})
