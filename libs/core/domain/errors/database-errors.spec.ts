import {
  ApiLockTimeout,
  ApiPoolConnectTimeout,
  isDatabaseUnreachableError,
  isPoolerSaturatedError,
  isLockTimeoutError,
  isPoolConnectTimeoutError,
  isRowLevelSecurityError,
  isTransactionConflictError,
  isTransactionWaitError
} from './database-errors'

// The shape Prisma gave for a raw query that hit lock_timeout, captured against a real PostgreSQL
const FROM_PRISMA_RAW = {
  name: 'PrismaClientKnownRequestError',
  code: 'P2010',
  meta: {
    driverAdapterError: {
      name: 'DriverAdapterError',
      cause: {
        originalCode: '55P03',
        originalMessage: 'canceling statement due to lock timeout',
        kind: 'postgres',
        code: '55P03'
      }
    }
  },
  message: 'Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`'
}

describe('isLockTimeoutError', () => {
  it.each([
    ['what Prisma gives for a raw query', FROM_PRISMA_RAW],
    ['the error of the driver itself', { code: '55P03' }],
    ['an error that wraps the driver error as its cause', { cause: { code: '55P03' } }],
    [
      'a model query: the code only in the cause of the adapter error',
      { code: 'P2034', meta: { driverAdapterError: { cause: { originalCode: '55P03' } } } }
    ]
  ])('knows %s', (_name, error) => {
    expect(isLockTimeoutError(error)).toBe(true)
  })

  it.each([
    [
      'another database error',
      { code: '23505', meta: { driverAdapterError: { cause: { originalCode: '23505' } } } }
    ],
    ['a deadlock, which is not a lock timeout', { code: '40P01' }],
    ['an error with a message and nothing else', new Error('boom')],
    ['a string', '55P03'],
    ['nothing', undefined],
    ['null', null],
    [
      'a message that only says the code (text a user typed can say it)',
      { code: 'P2002', message: 'Unique constraint failed on the name "Code: `55P03`"' }
    ]
  ])('does not take %s for one', (_name, error) => {
    expect(isLockTimeoutError(error)).toBe(false)
  })

  it('stops on an error that points back at itself', () => {
    const loop: Record<string, unknown> = { code: 'X' }
    loop['cause'] = loop

    expect(isLockTimeoutError(loop)).toBe(false)
  })
})

describe('ApiLockTimeout', () => {
  it('tells the client to come back after the time the database waits', () => {
    expect(ApiLockTimeout.RETRY_AFTER_SECONDS * 1000).toBe(ApiLockTimeout.MS)
    expect(ApiLockTimeout.SQL).toBe(`${ApiLockTimeout.MS / 1000}s`)
  })
})

describe('isTransactionWaitError', () => {
  it.each([
    [
      'what Prisma gives when no connection came free in time',
      { code: 'P2028', message: 'Unable to start a transaction in the given time.' }
    ],
    ['the same wrapped as the cause of another error', { cause: { code: 'P2028' } }],
    [
      'an expired transaction',
      {
        name: 'PrismaClientKnownRequestError',
        code: 'P2028',
        meta: { error: 'Transaction already closed' }
      }
    ]
  ])('knows %s', (_name, error) => {
    expect(isTransactionWaitError(error)).toBe(true)
  })

  it.each([
    ['a lock timeout, which has its own check', { code: '55P03' }],
    ['a unique violation', { code: 'P2002' }],
    [
      'a message that only says the code (text a user typed can say it)',
      { message: 'Unique constraint failed on the name "P2028"' }
    ],
    ['a string', 'P2028'],
    ['nothing', undefined]
  ])('does not take %s for one', (_name, error) => {
    expect(isTransactionWaitError(error)).toBe(false)
  })

  it('stops on an error that points back at itself', () => {
    const loop: Record<string, unknown> = { code: 'X' }
    loop['cause'] = loop

    expect(isTransactionWaitError(loop)).toBe(false)
  })
})

describe('isRowLevelSecurityError', () => {
  it.each([
    ['the error of the driver itself', { code: '42501' }],
    [
      'what Prisma gives for a raw query',
      { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '42501' } } } }
    ],
    ['an error that wraps the driver error as its cause', { cause: { code: '42501' } }],
    [
      'a model query: the code only in the cause of the adapter error',
      { code: 'P2004', meta: { driverAdapterError: { cause: { originalCode: '42501' } } } }
    ]
  ])('knows %s', (_name, error) => {
    expect(isRowLevelSecurityError(error)).toBe(true)
  })

  it.each([
    ['a foreign key failure', { code: 'P2003' }],
    [
      'a foreign key failure of the driver',
      { code: '23503', meta: { driverAdapterError: { cause: { originalCode: '23503' } } } }
    ],
    ['a lock timeout', { code: '55P03' }],
    ['a message that only says it', new Error('new row violates row-level security policy 42501')],
    ['a string', '42501'],
    ['null', null]
  ])('does not take %s for one', (_name, error) => {
    expect(isRowLevelSecurityError(error)).toBe(false)
  })

  it('stops on an error that points back at itself', () => {
    const loop: Record<string, unknown> = { code: 'X' }
    loop['cause'] = loop

    expect(isRowLevelSecurityError(loop)).toBe(false)
  })
})

describe('isTransactionConflictError', () => {
  it.each([
    ['Prisma write conflict', { code: 'P2034' }],
    ['a serialization failure of the driver', { cause: { originalCode: '40001' } }],
    [
      'a deadlock behind Prisma P2010',
      { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } }
    ]
  ])('finds %s', (_name, error) => {
    expect(isTransactionConflictError(error)).toBe(true)
  })

  it.each([
    [
      'a lock timeout',
      { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '55P03' } } } }
    ],
    ['a message that only says so', new Error('write conflict or a deadlock')],
    ['nothing', null],
    ['a string', 'P2034']
  ])('does not take %s for one', (_name, error) => {
    expect(isTransactionConflictError(error)).toBe(false)
  })
})

describe('isPoolConnectTimeoutError', () => {
  it.each([
    [
      'what pg gives when no connection came free in time',
      new Error('timeout exceeded when trying to connect')
    ],
    [
      'what pg gives when a new connection did not open in time',
      new Error('Connection terminated due to connection timeout')
    ],
    [
      'the same as the cause of another error',
      Object.assign(new Error('wrapper'), {
        cause: new Error('timeout exceeded when trying to connect')
      })
    ],
    [
      'the same inside the adapter error of Prisma',
      {
        code: 'P2010',
        meta: {
          driverAdapterError: { cause: new Error('timeout exceeded when trying to connect') }
        }
      }
    ]
  ])('knows %s', (_name, error) => {
    expect(isPoolConnectTimeoutError(error)).toBe(true)
  })

  it.each([
    ['an error that has timeout in its message', new Error('timeout while sending the email')],
    [
      'a longer message that contains the text (text a user typed can say it)',
      new Error('Unique constraint failed on the name "timeout exceeded when trying to connect"')
    ],
    ['a plain object that only says it', { message: 'timeout exceeded when trying to connect' }],
    ['a lock timeout, which has its own check', { code: '55P03' }],
    ['a string', 'timeout exceeded when trying to connect'],
    ['nothing', undefined]
  ])('does not take %s for one', (_name, error) => {
    expect(isPoolConnectTimeoutError(error)).toBe(false)
  })

  it('stops on an error that points back at itself', () => {
    const loop: Record<string, unknown> = { code: 'X' }
    loop['cause'] = loop

    expect(isPoolConnectTimeoutError(loop)).toBe(false)
  })
})

describe('isDatabaseUnreachableError', () => {
  it.each([
    ['too many connections for the role, from the driver', { code: '53300' }],
    [
      'too many connections, as Prisma wraps it',
      { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '53300' } } } }
    ],
    ['the server starting up', { code: '57P03' }],
    [
      'a server that cannot be reached, as Prisma wraps it',
      {
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { kind: 'DatabaseNotReachable', host: '127.0.0.1', port: 1 }
          }
        }
      }
    ]
  ])('knows %s', (_name, error) => {
    expect(isDatabaseUnreachableError(error)).toBe(true)
  })

  it.each([
    ['a unique violation', { code: '23505' }],
    ['a lock timeout', { code: '55P03' }],
    [
      'a refused outbound call (a plugin, a carrier or a bucket can raise it too)',
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:443'), { code: 'ECONNREFUSED' })
    ],
    ['a message that only says it', new Error('too many connections 53300 ECONNREFUSED')],
    ['a string', '53300'],
    ['null', null]
  ])('does not take %s for one', (_name, error) => {
    expect(isDatabaseUnreachableError(error)).toBe(false)
  })
})

// The texts are the ones PgBouncer sends (1.25.2 and 1.26.1: src/client.c, src/janitor.c, src/objects.c), in the shapes Prisma gave for them
const fromPooler = (message: string, code = '08P01') => ({
  code: 'P2010',
  meta: { driverAdapterError: { cause: { originalCode: code, originalMessage: message } } }
})
const SATURATED = [
  'query_wait_timeout',
  'no more connections allowed (max_client_conn)',
  'client connections exceeded (max_db_client_connections)',
  'client connections exceeded (max_user_client_connections)'
]
const NO_SERVER = [
  'server login has been failing, cached error: connect failed (server_login_retry)',
  'server login has been failing, cached error: database "x" does not exist (server_login_retry)',
  'client_login_timeout (server down)'
]

describe('the errors of a pooler (PgBouncer)', () => {
  it.each(SATURATED)('knows "%s" as a busy pooler, from Prisma and from the driver', message => {
    const driver = Object.assign(new Error(message), { code: '08P01' })
    for (const error of [fromPooler(message), driver]) {
      expect(isPoolerSaturatedError(error)).toBe(true)
      expect(isDatabaseUnreachableError(error)).toBe(false)
    }
  })

  it.each(NO_SERVER)('knows "%s" as a database that cannot be reached', message => {
    const driver = Object.assign(new Error(message), { code: '08P01' })
    for (const error of [fromPooler(message), driver]) {
      expect(isDatabaseUnreachableError(error)).toBe(true)
      expect(isPoolerSaturatedError(error)).toBe(false)
    }
  })

  it.each([
    ['another protocol violation', fromPooler('bad packet header')],
    [
      'a server that died with the query in flight, which may have run',
      fromPooler('server conn crashed?')
    ],
    ['a query cut by query_timeout, which may have run', fromPooler('query_timeout')],
    ['a client that took too long to log in', fromPooler('client_login_timeout')],
    ['a text that only holds the words', fromPooler('the query_wait_timeout was reached')],
    ['a text that starts like the cached error and goes on', fromPooler(`${NO_SERVER[0]} x`)],
    ['a text that ends like the cached error', fromPooler('x (server_login_retry)')],
    ['the words with another SQLSTATE', fromPooler('query_wait_timeout', '23505')],
    ['the words with no SQLSTATE', new Error('query_wait_timeout')],
    [
      'the SQLSTATE in one record and the words in another',
      { code: '08P01', cause: new Error('query_wait_timeout') }
    ],
    ['null', null]
  ])('does not take %s for one', (_name, error) => {
    expect(isPoolerSaturatedError(error)).toBe(false)
    expect(isDatabaseUnreachableError(error)).toBe(false)
  })

  it('does not offer a connection closed with a query in flight as safe to repeat', () => {
    const error = new Error('Connection terminated unexpectedly')
    expect(isPoolConnectTimeoutError(error)).toBe(false)
    expect(isPoolerSaturatedError(error)).toBe(false)
    expect(isDatabaseUnreachableError(error)).toBe(false)
  })

  it('stops on an error that wraps itself', () => {
    const loop: Record<string, unknown> = {}
    loop['cause'] = loop
    expect(isPoolerSaturatedError(loop)).toBe(false)
  })
})

describe('ApiPoolConnectTimeout', () => {
  it('never waits less than the tenant transactions do for a connection', () => {
    expect(ApiPoolConnectTimeout.DEFAULT_MS).toBeGreaterThanOrEqual(ApiLockTimeout.MS)
    expect(ApiPoolConnectTimeout.MIN_MS).toBeGreaterThanOrEqual(ApiLockTimeout.MS)
  })
})
