import {
  createDsrSellerRequestSchema,
  DSR_SELLER_DECISION_REASONS,
  DsrSellerDecisionReasons,
  dsrSellerApproveSchema,
  dsrSellerDecisionSchema,
  dsrSellerRejectSchema,
  DsrSellerLimits,
  retentionEndsOn,
  settleUnreadableSellerSchema
} from './dsr-seller-constants'

const valid = {
  documentType: '13',
  documentNumber: '01234567-8',
  identityProof: 'DUI seen in person on 2026-11-28'
}

describe('createDsrSellerRequestSchema', () => {
  it('takes the type, the number and the proof, and nothing else', () => {
    expect(createDsrSellerRequestSchema.safeParse(valid).success).toBe(true)
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, organizationId: 'x' }).success).toBe(
      false
    )
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, name: 'Ana' }).success).toBe(false)
  })

  it('refuses a number that is too long or has characters a document never has', () => {
    const tooLong = 'A'.repeat(DsrSellerLimits.DOCUMENT_NUMBER_MAX_LENGTH + 1)
    expect(
      createDsrSellerRequestSchema.safeParse({ ...valid, documentNumber: tooLong }).success
    ).toBe(false)
    expect(
      createDsrSellerRequestSchema.safeParse({ ...valid, documentNumber: "1' OR '1" }).success
    ).toBe(false)
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, documentNumber: '' }).success).toBe(
      false
    )
  })

  it('refuses a type that is not one or two digits', () => {
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, documentType: '1x' }).success).toBe(
      false
    )
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, documentType: '123' }).success).toBe(
      false
    )
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, documentType: '2' }).success).toBe(
      true
    )
  })

  it('bounds the proof of identity on both sides', () => {
    expect(
      createDsrSellerRequestSchema.safeParse({ ...valid, identityProof: 'short' }).success
    ).toBe(false)
    const long = 'x'.repeat(DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH + 1)
    expect(createDsrSellerRequestSchema.safeParse({ ...valid, identityProof: long }).success).toBe(
      false
    )
  })
})

describe('settleUnreadableSellerSchema', () => {
  it('takes a code of reason and refuses free text or other fields', () => {
    expect(settleUnreadableSellerSchema.safeParse({ reason: 'key_lost' }).success).toBe(true)
    expect(settleUnreadableSellerSchema.safeParse({ reason: 'because I say so' }).success).toBe(
      false
    )
    expect(settleUnreadableSellerSchema.safeParse({ reason: 'key_lost', note: 'x' }).success).toBe(
      false
    )
  })
})

describe('retentionEndsOn', () => {
  it('adds the years to the day, in UTC', () => {
    expect(retentionEndsOn(new Date('2026-11-28T23:30:00.000Z'), 10)).toBe('2036-11-28')
  })

  it('never ends before the years it names when the day has no counterpart', () => {
    expect(retentionEndsOn(new Date('2028-02-29T00:00:00.000Z'), 10)).toBe('2038-03-01')
  })
})

describe('the reason of each decision on the request of a seller (reason x action)', () => {
  it('approves only with "identity verified", with the box ticked', () => {
    for (const reason of DSR_SELLER_DECISION_REASONS) {
      expect(dsrSellerApproveSchema.safeParse({ confirm: true, reason }).success).toBe(
        reason === DsrSellerDecisionReasons.IDENTITY_VERIFIED
      )
    }
    expect(
      dsrSellerApproveSchema.safeParse({
        confirm: false,
        reason: DsrSellerDecisionReasons.IDENTITY_VERIFIED
      }).success
    ).toBe(false)
  })

  it('rejects with every reason but "identity verified"', () => {
    for (const reason of DSR_SELLER_DECISION_REASONS) {
      expect(dsrSellerRejectSchema.safeParse({ reason }).success).toBe(
        reason !== DsrSellerDecisionReasons.IDENTITY_VERIFIED
      )
    }
  })

  it('closes with every reason of the list, and with nothing outside it', () => {
    for (const reason of DSR_SELLER_DECISION_REASONS) {
      expect(dsrSellerDecisionSchema.safeParse({ reason }).success).toBe(true)
    }
    expect(dsrSellerDecisionSchema.safeParse({ reason: 'free text' }).success).toBe(false)
  })
})
