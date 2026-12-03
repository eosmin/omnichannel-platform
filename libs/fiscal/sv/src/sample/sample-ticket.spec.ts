import { SvRepresentation } from '../sv-constants'

import { sampleRepresentation } from './sample-ticket'

const AT = new Date('2026-12-03T15:00:00.000Z')

describe('the sample ticket', () => {
  it('is an invoice of the test environment on a roll of 80 mm, with a code to scan', () => {
    const sample = sampleRepresentation(3, AT)
    expect(sample.roll).toEqual({ widthMm: 80 })
    expect(sample.notices).toEqual([SvRepresentation.TEST_NOTICE])
    expect(sample.qrUrl).toContain('ambiente=00')
    // The items and the line of the shipping
    expect(sample.table?.rows).toHaveLength(4)
  })
})
