import { isoDateSchema, isoDateTimeSchema } from './calendar-schemas'
import { scheduledDeliveryDateSchema } from './order-schemas'
import { isoDaySchema } from './shipment-schemas'

// A year the database cannot hold passes every shape check and ends as a 500 when it is queried or written
describe.each([
  ['isoDateSchema', isoDateSchema],
  ['isoDaySchema', isoDaySchema],
  ['scheduledDeliveryDateSchema', scheduledDeliveryDateSchema]
])('%s', (_name, schema) => {
  it.each(['0001-01-01', '2028-02-29', '9999-12-31'])('takes %s', day => {
    expect(schema.safeParse(day).success).toBe(true)
  })

  it.each(['0000-01-01', '0000-12-31', '2027-02-29', '2027-13-01', 'tomorrow'])(
    'refuses %s',
    day => {
      expect(schema.safeParse(day).success).toBe(false)
    }
  )
})

describe('isoDateTimeSchema', () => {
  it.each(['0001-01-01T00:00:00Z', '2027-01-01T06:00:00.000Z', '9999-12-31T23:59:59Z'])(
    'takes %s',
    at => {
      expect(isoDateTimeSchema().safeParse(at).success).toBe(true)
    }
  )

  it.each(['0000-01-01T00:00:00Z', '0000-12-31T23:59:59Z', '2027-02-29T00:00:00Z'])(
    'refuses %s',
    at => {
      expect(isoDateTimeSchema().safeParse(at).success).toBe(false)
    }
  )

  // The instant is what is stored: an offset can carry a day of the year 1 or 9999 across the edge
  it('judges the instant, not the text, when an offset is allowed', () => {
    const schema = isoDateTimeSchema({ offset: true })
    expect(schema.safeParse('0001-01-01T00:00:00+14:00').success).toBe(false)
    expect(schema.safeParse('9999-12-31T23:59:59-14:00').success).toBe(false)
    expect(schema.safeParse('0001-01-01T14:00:00+14:00').success).toBe(true)
    expect(schema.safeParse('0000-12-31T20:00:00-06:00').success).toBe(true)
  })

  it('takes an offset only when asked to', () => {
    expect(isoDateTimeSchema().safeParse('2027-01-01T00:00:00+01:00').success).toBe(false)
  })
})

// One thing wrong, one issue: a text that is no date is not also "out of range"
it.each(['tomorrow', '2027-02-29'])('says only once what is wrong with %s', value => {
  expect(isoDateSchema.safeParse(value).error?.issues).toHaveLength(1)
  expect(isoDateTimeSchema().safeParse(value).error?.issues).toHaveLength(1)
})
