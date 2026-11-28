import { FiscalAnnexLimits, FiscalAnnexScreen } from '@platform/core/domain'

// The question of the screen of the annexes of the monthly return: which annex, of which month. The month is a calendar month counted
// in the zone of the tax country (the first one suggested is the last one that ended there, because a return is made once its month is
// over); the api checks the year and the month again and the provider decides where the month begins and ends.

export interface AnnexMonth {
  year: number
  month: number
}

export const AnnexProblems = {
  ANNEX: 'annex',
  YEAR: 'year',
  MONTH: 'month',
  FUTURE: 'future'
} as const
export type AnnexProblem = (typeof AnnexProblems)[keyof typeof AnnexProblems]

// The year and the month the clock reads in the zone of the tax country
export function monthOfClock(
  clock: Date,
  timeZone: string = FiscalAnnexScreen.DEFAULT_TIME_ZONE
): AnnexMonth {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric'
  }).formatToParts(clock)
  const read = (type: string): number =>
    Number(parts.find(part => part.type === type)?.value ?? Number.NaN)
  return { year: read('year'), month: read('month') }
}

// The month a return is made for: the one before the current month of the zone (January's is December of the year before)
export function defaultAnnexMonth(clock: Date): AnnexMonth {
  const { year, month } = monthOfClock(clock)
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 }
}

// The years offered, the latest first: from the first the api accepts to the current one of the zone
export function annexYears(clock: Date): number[] {
  const last = Math.min(monthOfClock(clock).year, FiscalAnnexLimits.LAST_YEAR)
  const years: number[] = []
  for (let year = last; year >= FiscalAnnexLimits.FIRST_YEAR; year -= 1) years.push(year)
  return years
}

export const ANNEX_MONTHS: readonly number[] = Array.from({ length: 12 }, (_, index) => index + 1)

export function annexProblem(
  draft: { annexId: string } & AnnexMonth,
  clock: Date
): AnnexProblem | null {
  if (draft.annexId === '') return AnnexProblems.ANNEX
  if (
    !Number.isInteger(draft.year) ||
    draft.year < FiscalAnnexLimits.FIRST_YEAR ||
    draft.year > FiscalAnnexLimits.LAST_YEAR
  ) {
    return AnnexProblems.YEAR
  }
  if (!Number.isInteger(draft.month) || draft.month < 1 || draft.month > 12) {
    return AnnexProblems.MONTH
  }
  const now = monthOfClock(clock)
  // A month that has not begun has no documents: nothing is asked of the api for it
  return draft.year * 12 + draft.month > now.year * 12 + now.month ? AnnexProblems.FUTURE : null
}

// The name of the file saved on the person's computer: no name is known that the loader of the tax authority asks, so this one says what
// the file is and for which month. Only what the id and the month say goes in it (the id is `[a-z][a-z0-9-]*`, as the api checks).
export function annexFileName(annexId: string, year: number, month: number): string {
  const cleaned = annexId.replace(/[^a-z0-9-]/g, '')
  // An id with nothing left of it still gets a name that says what the file is
  const id = cleaned === '' ? 'annex' : cleaned
  return `anexo-${id}-${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}.csv`
}
