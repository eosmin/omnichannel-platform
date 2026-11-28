import {
  annexFileName,
  annexProblem,
  annexYears,
  AnnexProblems,
  defaultAnnexMonth,
  monthOfClock
} from './annex-form'

describe('the month of an annex', () => {
  it('reads the month in the zone of the tax country, not in the one of the browser', () => {
    // 02:00 UTC of 1 December is still 30 November at 20:00 in El Salvador (UTC-6)
    expect(monthOfClock(new Date('2026-12-01T02:00:00Z'))).toEqual({ year: 2026, month: 11 })
    // 06:00 UTC of 1 December is 00:00 there: the month has begun
    expect(monthOfClock(new Date('2026-12-01T06:00:00Z'))).toEqual({ year: 2026, month: 12 })
  })

  it('suggests the last month that ended, and December of the year before in January', () => {
    expect(defaultAnnexMonth(new Date('2026-11-28T12:00:00Z'))).toEqual({ year: 2026, month: 10 })
    expect(defaultAnnexMonth(new Date('2026-12-01T05:59:00Z'))).toEqual({ year: 2026, month: 10 })
    expect(defaultAnnexMonth(new Date('2026-12-01T06:00:00Z'))).toEqual({ year: 2026, month: 11 })
    // New Year's Eve at night in El Salvador is already January in UTC
    expect(defaultAnnexMonth(new Date('2027-01-01T03:00:00Z'))).toEqual({ year: 2026, month: 11 })
    expect(defaultAnnexMonth(new Date('2027-01-01T06:00:00Z'))).toEqual({ year: 2026, month: 12 })
  })

  it('offers the years from the latest one down to the first the api accepts', () => {
    const years = annexYears(new Date('2026-06-15T12:00:00Z'))
    expect(years[0]).toBe(2026)
    expect(years.at(-1)).toBe(2022)
  })

  it('tells what is wrong before asking, and refuses a month that has not begun', () => {
    const clock = new Date('2026-11-28T12:00:00Z')
    const ok = { annexId: 'a', year: 2026, month: 10 }
    expect(annexProblem(ok, clock)).toBeNull()
    // The current month can be taken out (a preview before it ends is the person's call)
    expect(annexProblem({ ...ok, month: 11 }, clock)).toBeNull()
    expect(annexProblem({ ...ok, month: 12 }, clock)).toBe(AnnexProblems.FUTURE)
    expect(annexProblem({ ...ok, annexId: '' }, clock)).toBe(AnnexProblems.ANNEX)
    expect(annexProblem({ ...ok, year: 2021 }, clock)).toBe(AnnexProblems.YEAR)
    expect(annexProblem({ ...ok, month: 13 }, clock)).toBe(AnnexProblems.MONTH)
    expect(annexProblem({ ...ok, month: 1.5 }, clock)).toBe(AnnexProblems.MONTH)
  })

  it('names the file by the annex and the month only', () => {
    expect(annexFileName('sales-taxpayers', 2026, 3)).toBe('anexo-sales-taxpayers-2026-03.csv')
    expect(annexFileName('a/../b c', 2026, 11)).toBe('anexo-abc-2026-11.csv')
    expect(annexFileName('_', 2026, 11)).toBe('anexo-annex-2026-11.csv')
  })
})
