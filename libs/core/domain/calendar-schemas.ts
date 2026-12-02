import { z } from 'zod'

// The dates a client may send. A shape check alone lets in the year 0000, which Postgres refuses ("date/time field
// value out of range") and which then reads as a failure of the server instead of a bad request.
export const CalendarLimits = { FIRST_YEAR: 1, LAST_YEAR: 9999 } as const

// Judged on the instant, since that is what is stored: an offset can carry it into the year before or after
const isStorableInstant = (value: string): boolean => {
  const year = new Date(value).getUTCFullYear()
  // No year at all is not a date: the format check has already said so
  return (
    Number.isNaN(year) || (year >= CalendarLimits.FIRST_YEAR && year <= CalendarLimits.LAST_YEAR)
  )
}

const OUT_OF_RANGE = { message: 'the date is out of range' }

// A day as 'YYYY-MM-DD'
export const isoDateSchema = z.iso.date().refine(isStorableInstant, OUT_OF_RANGE)

// A moment, in UTC unless an offset is asked for
export const isoDateTimeSchema = (
  options?: Parameters<typeof z.iso.datetime>[0]
): z.ZodISODateTime => z.iso.datetime(options).refine(isStorableInstant, OUT_OF_RANGE)
