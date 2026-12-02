import { describeFailure } from './sealed-sweep.failure'

describe('What the sealed sweep says of a failure', () => {
  const failure = (code: unknown): Error =>
    Object.assign(new TypeError('row (secret-value) postgresql://u:secret-value@h/d'), { code })

  it('names the error and the code of the database client, never the message', () => {
    expect(describeFailure(failure('P1001'))).toBe('TypeError P1001')
  })

  it.each(['28P01', '42501', 'ECONNREFUSED', 'ETIMEDOUT'])(
    'names the code of Postgres or of the socket: %s',
    code => {
      expect(describeFailure(failure(code))).toBe(`TypeError ${code}`)
    }
  )

  it.each([['secret-value'], ['P1001 secret-value'], [42], [undefined]])(
    'leaves out a code that is not one of the client: %s',
    code => {
      expect(describeFailure(failure(code))).toBe('TypeError')
    }
  )
})
