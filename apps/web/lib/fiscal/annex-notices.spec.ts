import { FiscalAnnexNotices } from '@platform/core/domain'

import { parseAnnexNotices } from './annex-notices'

describe('the notices of an annex', () => {
  it('reads the code=count pairs the api sends', () => {
    expect(parseAnnexNotices('left_out=2,re_export=1')).toEqual([
      { code: FiscalAnnexNotices.LEFT_OUT, count: 2 },
      { code: FiscalAnnexNotices.RE_EXPORT, count: 1 }
    ])
  })

  it('adds up a code that is repeated', () => {
    expect(parseAnnexNotices('left_out=2,left_out=3')).toEqual([
      { code: FiscalAnnexNotices.LEFT_OUT, count: 5 }
    ])
  })

  it('has none when the header is missing or empty', () => {
    expect(parseAnnexNotices(null)).toEqual([])
    expect(parseAnnexNotices('  ')).toEqual([])
  })

  it('drops a code it has no words for and a count that is not a whole positive number', () => {
    expect(
      parseAnnexNotices('mystery=3,left_out=0,left_out=-1,left_out=1.5,left_out=x,left_out,=,a=b=c')
    ).toEqual([])
    expect(parseAnnexNotices('mystery=3, left_out=4 ')).toEqual([
      { code: FiscalAnnexNotices.LEFT_OUT, count: 4 }
    ])
  })
})
