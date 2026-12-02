import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'

import { pino } from 'pino'

import { REDACTED } from '@platform/core/domain'

import { buildPinoHttpOptions } from './logger-options'
import { scrubDatabaseErrors, scrubRowText } from './scrub-database-error'

// A marker that stands for a customer's address: it must never reach a log line
const EMAIL = 'ana.perez@example.com'
const ROW = `Failing row contains (6f9c443a, 672b5bdb, https://pii.example/${EMAIL}, {order.created}, \\x01020304, active, 0)`

function capture() {
  const chunks: string[] = []
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString())
      done()
    }
  })
  const logger = pino(buildPinoHttpOptions({ level: 'debug' }) as never, stream)
  return { lines: () => chunks, logger }
}

// What pg raises for a violated CHECK: the row is in `detail`
function pgCheckError(): Error {
  return Object.assign(
    new Error(
      'new row for relation "webhooks" violates check constraint "chk_webhooks_secret_bound"'
    ),
    {
      name: 'DatabaseError',
      code: '23514',
      detail: `${ROW}.`,
      schema: 'public',
      table: 'webhooks',
      constraint: 'chk_webhooks_secret_bound',
      routine: 'ExecConstraints'
    }
  )
}

// What Prisma raises through a driver adapter: the DETAIL is in meta.driverAdapterError.cause
function prismaCheckError(): Error {
  const driverError = Object.assign(new Error('DriverAdapterError'), {
    stack: `DriverAdapterError: ${ROW}.\n    at adapter (file.js:1:1)`
  })
  return Object.assign(new Error('Invalid `prisma.webhook.create()` invocation'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2039',
    meta: {
      modelName: 'Webhook',
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: '23514',
          originalMessage: 'new row violates check constraint "chk_webhooks_secret_bound"',
          kind: 'postgres',
          detail: `${ROW}.`,
          column: 'secret',
          hint: undefined
        },
        stack: driverError.stack
      }
    }
  })
}

describe('log line of a database error', () => {
  it('keeps the row of a CHECK violation of Prisma out of the line and keeps what operations need', () => {
    const { lines, logger } = capture()

    logger.error({ err: prismaCheckError() }, 'request failed with a server error')

    const line = lines().join('')
    expect(line).not.toContain(EMAIL)
    expect(line).not.toContain('Failing row contains (6f9c')
    const parsed = JSON.parse(line) as {
      err: { meta: { driverAdapterError: { cause: Record<string, unknown>; stack: string } } }
    }
    const cause = parsed.err.meta.driverAdapterError.cause
    expect(cause['detail']).toBe(REDACTED)
    expect(cause).toMatchObject({ originalCode: '23514', column: 'secret' })
    expect(parsed.err.meta.driverAdapterError.stack).toContain('Failing row contains ([redacted])')
  })

  it('keeps the row of a CHECK violation of raw pg out of the line', () => {
    const { lines, logger } = capture()

    logger.error({ err: pgCheckError() }, 'request failed with a server error')

    const line = lines().join('')
    expect(line).not.toContain(EMAIL)
    const parsed = JSON.parse(line) as { err: Record<string, unknown> }
    expect(parsed.err).toMatchObject({
      code: '23514',
      detail: REDACTED,
      schema: 'public',
      table: 'webhooks',
      constraint: 'chk_webhooks_secret_bound',
      routine: 'ExecConstraints'
    })
  })

  it('keeps the value of a unique violation out of the line and leaves the column', () => {
    const { lines, logger } = capture()
    const unique = Object.assign(
      new Error(`duplicate key value; Key (email)=(${EMAIL}) already exists.`),
      {
        code: '23505',
        detail: `Key (email)=(${EMAIL}) already exists.`,
        constraint: 'customers_email_key'
      }
    )

    logger.error({ err: unique }, 'request failed with a server error')

    const line = lines().join('')
    expect(line).not.toContain(EMAIL)
    expect(line).toContain('Key (email)=([redacted]) already exists.')
    expect(line).toContain('customers_email_key')
  })

  it('reaches an error nested in a cause and one inside `error:` of a context log', () => {
    const { lines, logger } = capture()
    const inner = pgCheckError()
    inner.stack = `DatabaseError: ${ROW}.\n    at adapter (file.js:1:1)`
    const wrapper = new Error('could not save', { cause: inner })

    logger.error({ err: wrapper }, 'wrapped')
    logger.error({ error: new Error('could not save', { cause: pgCheckError() }) }, 'context')
    logger.error({ job: { failure: pgCheckError() } }, 'nested in a context')

    const joined = lines().join('')
    expect(joined).not.toContain(EMAIL)
    expect(lines()).toHaveLength(3)
    const [wrapped, context, nested] = lines().map(
      line => JSON.parse(line) as Record<string, unknown>
    )
    expect((wrapped?.['err'] as { stack: string }).stack).toContain(
      'Failing row contains ([redacted])'
    )
    expect((context?.['error'] as { cause: { detail: string } }).cause.detail).toBe(REDACTED)
    expect((nested?.['job'] as { failure: { detail: string } }).failure.detail).toBe(REDACTED)
  })

  it('leaves the detail of an error that is not from the database as it is', () => {
    const { lines, logger } = capture()
    const http = Object.assign(new Error('bad request'), {
      code: 'ERR_BAD_REQUEST',
      detail: 'field name is empty'
    })
    const other = Object.assign(new Error('lock'), {
      code: '40001',
      detail: 'Process 1 waits for ShareLock'
    })

    logger.error({ err: http }, 'http')
    logger.error({ err: other }, 'serialization')
    logger.error(
      { err: Object.assign(new Error('state'), { code: '25P02', detail: 'aborted transaction' }) },
      'state'
    )

    const [first, second, third] = lines().map(
      line => JSON.parse(line) as { err: { detail: string } }
    )
    expect(third?.err.detail).toBe('aborted transaction')
    expect(first?.err.detail).toBe('field name is empty')
    expect(second?.err.detail).toBe('Process 1 waits for ShareLock')
  })
})

describe('scrubDatabaseErrors, what is not a database error', () => {
  it('returns the same reference for a value with nothing to scrub, and leaves Set, Map, toJSON and emitters alone', () => {
    const emitter = new EventEmitter()
    const value = {
      tags: new Set(['a']),
      map: new Map([['k', 1]]),
      price: { toJSON: () => '12.50' },
      socket: emitter,
      error: new Error('plain')
    }

    expect(scrubDatabaseErrors(value)).toBe(value)
  })

  it('logs a Set, a Map and a value with toJSON as before', () => {
    const { lines, logger } = capture()

    logger.info({ tags: new Set(['a']), price: { toJSON: () => '12.50' } }, 'context')

    expect(JSON.parse(lines().join(''))).toMatchObject({ tags: ['a'], price: '12.50' })
  })
})

describe('scrubDatabaseErrors, limits', () => {
  it('does not log a database error that comes after a limit or inside a cycle', () => {
    const { lines, logger } = capture()
    const cyclic: Record<string, unknown> = { error: pgCheckError() }
    cyclic['self'] = cyclic
    let deep: unknown = pgCheckError()
    for (let level = 0; level < 40; level += 1) deep = { child: deep }
    const wide = [...Array.from({ length: 6000 }, () => 1), pgCheckError()]

    logger.error({ cyclic, deep, wide }, 'limits')

    expect(lines().join('')).not.toContain(EMAIL)
  })

  it('does not log a node whose getter throws', () => {
    const hostile = {
      get detail(): string {
        throw new Error('getter')
      },
      code: '23514'
    }

    expect(scrubDatabaseErrors({ hostile })).toEqual({ hostile: '[truncated]' })
  })
})

describe('scrubDatabaseErrors', () => {
  it('never changes its input and survives a cycle and a depth past the limit', () => {
    const error = pgCheckError()
    const cyclic: Record<string, unknown> = { code: '23514', detail: 'Key (a)=(b) already exists.' }
    cyclic['self'] = cyclic
    let deep: Record<string, unknown> = { code: '23514', detail: 'x' }
    for (let level = 0; level < 40; level += 1) deep = { child: deep }

    expect(() => scrubDatabaseErrors(cyclic)).not.toThrow()
    expect(() => scrubDatabaseErrors(deep)).not.toThrow()
    scrubDatabaseErrors(error)
    expect((error as unknown as { detail: string }).detail).toContain(EMAIL)
  })
})

describe('log line of a data exception with a value in its message', () => {
  it('takes the quoted value out of message and stack, in the shapes Postgres writes', () => {
    const { lines, logger } = capture()
    const shapes = [
      `date/time field value out of range: "${EMAIL}"`,
      `time zone "${EMAIL}" not recognized`,
      `invalid input syntax for type uuid: "${EMAIL}"`
    ]

    for (const message of shapes) {
      const error = Object.assign(new Error(message), {
        code: '22008',
        routine: 'DateTimeParseError'
      })
      error.stack = `error: ${message}\n    at query (file.js:1:1)`
      logger.error({ err: error }, 'data exception')
    }

    expect(lines().join('')).not.toContain(EMAIL)
    const [first] = lines().map(
      line => JSON.parse(line) as { err: { message: string; routine: string; stack: string } }
    )
    // What follows a closed value is kept: the frames of the stack are what operations read
    expect(first?.err.stack).toContain('at query (file.js:1:1)')
    expect(first?.err).toMatchObject({
      message: 'date/time field value out of range: "[redacted]"',
      routine: 'DateTimeParseError'
    })
  })

  it('leaves the quotes of an error that is not a data exception', () => {
    const { lines, logger } = capture()
    const other = Object.assign(new Error('relation "orders" does not exist'), { code: '42P01' })
    const unique = Object.assign(new Error('violates unique constraint "customers_email_key"'), {
      code: '23505'
    })

    logger.error({ err: other }, 'missing')
    logger.error({ err: unique }, 'unique')

    expect(lines().join('')).toContain('relation \\"orders\\" does not exist')
    expect(lines().join('')).toContain('unique constraint \\"customers_email_key\\"')
  })
})

describe('log line with the text of a database error under any key', () => {
  it('takes the values out of String(error), error.message and a key that is not a message', () => {
    const { lines, logger } = capture()
    const uuid = Object.assign(new Error(`invalid input syntax for type uuid: "${EMAIL}"`), {
      code: '22P02'
    })
    const unique = Object.assign(new Error(`Key (email)=(${EMAIL}) already exists.`), {
      code: '23505'
    })

    logger.error({ err: String(uuid) }, 'as text')
    logger.error({ reason: unique.message, job: { failure: [uuid.message] } }, 'as a field')
    logger.warn({ err: `Error: date/time field value out of range: "${EMAIL}"` }, 'date')
    logger.warn({ note: `time zone "${EMAIL}" not recognized` }, 'zone')

    expect(lines().join('')).not.toContain(EMAIL)
    expect(lines().join('')).toContain('Key (email)=([redacted]) already exists.')
  })

  it('leaves the text of a log that holds no value alone', () => {
    const { lines, logger } = capture()

    logger.info({ note: 'the value "x" was kept, and the key (a) too', other: 'invalid' }, 'plain')

    expect(JSON.parse(lines().join(''))).toMatchObject({
      note: 'the value "x" was kept, and the key (a) too',
      other: 'invalid'
    })
  })

  it('redacts the internal query of a data exception inside plpgsql', () => {
    const { lines, logger } = capture()

    logger.error(
      {
        err: Object.assign(new Error('boom'), {
          code: '22P02',
          internalQuery: `SELECT '${EMAIL}'::int`
        })
      },
      'plpgsql'
    )

    expect(lines().join('')).not.toContain(EMAIL)
  })
})

describe('scrubRowText, values of a data exception', () => {
  it('takes the value out of an invalid input and of an out of range', () => {
    expect(scrubRowText(`invalid input syntax for type uuid: "${EMAIL}"`)).toBe(
      'invalid input syntax for type uuid: "[redacted]"'
    )
    expect(scrubRowText(`value "${EMAIL}" is out of range for type integer`)).toBe(
      'value "[redacted]" is out of range for type integer'
    )
  })

  it('takes the values of an exclusion constraint and the WHERE of a raised error', () => {
    expect(
      scrubRowText(`conflicting key value; existing key (a, b)=(1, ${EMAIL}) conflicts with x`)
    ).not.toContain(EMAIL)
    const { lines, logger } = capture()
    logger.error(
      {
        err: Object.assign(new Error('raised'), {
          code: 'P0001',
          where: `PL/pgSQL ${EMAIL}`,
          detail: EMAIL
        })
      },
      'raised'
    )
    expect(lines().join('')).not.toContain(EMAIL)
  })
})

describe('scrubRowText', () => {
  it('cuts the row even when a value holds a parenthesis and a line break', () => {
    const text = `x Failing row contains (a, b) c,\nsecret ${EMAIL}).\n    at file.js:1:1`

    const scrubbed = scrubRowText(text)

    expect(scrubbed).not.toContain(EMAIL)
    expect(scrubbed).toContain('Failing row contains ([redacted])')
    expect(scrubbed).toContain('at file.js:1:1')
  })

  it('keeps the columns of a key, even an expression, and drops its values', () => {
    expect(scrubRowText(`Key (store_id, lower(email::text))=(s1, ${EMAIL}) already exists.`)).toBe(
      'Key (store_id, lower(email::text))=([redacted]) already exists.'
    )
    expect(scrubRowText('Key (store_id)=(s1) is not present in table "stores".')).toBe(
      'Key (store_id)=([redacted]) is not present in table "stores".'
    )
  })

  it('leaves a text without a row alone', () => {
    expect(scrubRowText('Key figures are (fine)')).toBe('Key figures are (fine)')
  })
})

// Every string that is logged goes through the scrub, so a text an attacker shapes must not cost more than its length
describe('scrubRowText, time', () => {
  const SIZE = 100_000
  const shapes: Array<[string, (size: number) => string]> = [
    ['invalid and a long text', size => `invalid ${'x'.repeat(size)}`],
    ['a text and invalid at the end', size => `${'x'.repeat(size)} invalid`],
    ['spaces and invalid', size => `${' '.repeat(size)}invalid`],
    ['invalid repeated', size => 'invalid '.repeat(size / 8)],
    ['out of range repeated', size => 'out of range '.repeat(size / 13)],
    ['out of range after a long word', size => `${'a'.repeat(size)}out of range`],
    ['Key ( repeated', size => 'Key ('.repeat(size / 5)],
    ['Key (a)=( repeated', size => 'Key (a)=('.repeat(size / 10)],
    ['Failing row repeated', size => 'Failing row contains ('.repeat(size / 22)],
    ['line breaks after a row', size => `Failing row contains (${'\n'.repeat(size)}`],
    ['time zone repeated', size => 'time zone "'.repeat(size / 11)],
    ['value repeated', size => 'value "'.repeat(size / 7)],
    ['colon and quote repeated', size => 'invalid a: "'.repeat(size / 12)]
  ]

  it.each(shapes)('takes linear time for %s', (_name, build) => {
    const time = (size: number): number => {
      const text = build(size)
      const start = process.hrtime.bigint()
      scrubRowText(text)
      return Number(process.hrtime.bigint() - start) / 1e6
    }

    time(10_000)
    const full = time(SIZE)
    const double = time(SIZE * 2)

    expect(full).toBeLessThan(250)
    expect(double).toBeLessThan(500)
  })

  it('reads a text only up to its limit and does not keep the rest', () => {
    const long = `Failing row contains (${'a'.repeat(70_000)}${EMAIL}`

    const scrubbed = scrubRowText(`x ${long}`)

    expect(scrubbed).not.toContain(EMAIL)
    expect(scrubbed.endsWith('[truncated]')).toBe(true)
  })
})

describe('scrubRowText, a value that is not closed', () => {
  it('cuts a value whose closing quote is missing, or is on another line', () => {
    expect(scrubRowText(`invalid input syntax for type uuid: "${EMAIL}`)).not.toContain(EMAIL)
    const withBreak = scrubRowText(`invalid input syntax for type text: "l1\n${EMAIL}"`)
    expect(withBreak).not.toContain(EMAIL)
    expect(withBreak.startsWith('invalid input syntax for type text: "[redacted]')).toBe(true)
  })

  it('keeps the start of a value out of the line when the limit cuts it', () => {
    for (const lead of [65_531, 65_524]) {
      const prefix = 'x'.repeat(lead - 'invalid input syntax for type uuid: "'.length)
      const text = `${prefix}invalid input syntax for type uuid: "${EMAIL}${'y'.repeat(100)}`

      const scrubbed = scrubRowText(text)

      expect(scrubbed).not.toContain('ana.p')
      expect(scrubbed.endsWith('[truncated]')).toBe(true)
    }
  })

  it('cuts the start of a time zone or a value whose ending the limit took away', () => {
    const text = `${'x'.repeat(65_520)}time zone "${EMAIL}`

    expect(scrubRowText(text)).not.toContain('ana.p')
  })

  it('does the same inside a data exception, whose message is cut in every quote', () => {
    const { lines, logger } = capture()
    const error = Object.assign(new Error(`bad: "${EMAIL}`), { code: '22P02' })
    const broken = Object.assign(new Error(`bad: "l1\n${EMAIL}"`), { code: '22P02' })

    logger.error({ err: error }, 'unclosed')
    logger.error({ err: broken }, 'line break')

    expect(lines().join('')).not.toContain(EMAIL)
  })

  it('takes linear time for a quote that is never closed, on many lines', () => {
    const text = 'invalid input syntax for type uuid: "x\n'.repeat(1700)
    const start = process.hrtime.bigint()

    scrubRowText(text)

    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(250)
  })
})

describe('scrubRowText, an anchor with an ending', () => {
  it.each([8, 14, 25])(
    'keeps the start of a value out of the line when the limit cuts it at %s',
    offset => {
      const anchor = 'value "'
      const pad = 'a'.repeat(65_536 - anchor.length - offset)
      const text = `${pad}${anchor}${EMAIL}" is out of range for type integer`

      const scrubbed = scrubRowText(text)

      expect(scrubbed).not.toContain('ana.p')
      expect(scrubbed.endsWith('[truncated]')).toBe(true)
    }
  )

  it('cuts a value with a line break inside, up to its ending', () => {
    for (const text of [
      `time zone "l1\n${EMAIL}" not recognized`,
      `value "l1\n${EMAIL}" is out of range for type integer`
    ]) {
      const scrubbed = scrubRowText(text)

      expect(scrubbed).not.toContain(EMAIL)
    }
  })

  it('leaves a plain text with the same words and no ending alone', () => {
    expect(scrubRowText('the time zone "UTC" was set, the value "x" is kept')).toBe(
      'the time zone "UTC" was set, the value "x" is kept'
    )
  })
})
