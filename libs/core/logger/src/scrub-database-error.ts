import {
  REDACTED,
  REDACTION_CIRCULAR,
  REDACTION_MAX_DEPTH,
  REDACTION_MAX_NODES,
  REDACTION_TRUNCATED
} from '@platform/core/domain'

// An error of the database that holds a value of the data (SQLSTATE class 22 data exception, 23 constraint,
// P0 raise_exception of a trigger) puts the row or the value that failed in its DETAIL and WHERE ("Failing row
// contains (...)", "Key (col)=(value) already exists") and in its message ("invalid input syntax for type uuid:
// "value""). That is customer data, and the log is not where it belongs. What operations need (code, constraint,
// table, column, schema, routine, the name of the column in a key) stays.
const DATABASE_DATA_STATE = /^(?:22|23|P0)[0-9A-Z]{3}$/

// pg names its SQLSTATE `code`; the driver adapter of Prisma names it `originalCode` (its own `code` is Pxxxx)
const STATE_FIELDS: readonly string[] = ['code', 'originalCode']
const VALUE_FIELDS: ReadonlySet<string> = new Set(['detail', 'where', 'internalQuery'])
// The fields that carry text a row can be written in
const TEXT_FIELDS: ReadonlySet<string> = new Set(['message', 'stack', 'originalMessage'])

// The row runs to the end of the text, or to the first frame of a stack: a value can hold a ")" or a line break,
// and a cut that stops early would leave the rest of the row in the line
const FAILING_ROW = /Failing row contains \([\s\S]*?(?=\n\s+at\s|$)/g
// Key (columns)=(values) followed by what Postgres says next; "conflicts with existing key" is the exclusion
// constraint. A column can be an expression: lower(email).
const KEY_VALUE =
  /[Kk]ey \(((?:[^()]|\([^()]*\))*)\)=\([\s\S]*?\)(?= (?:already exists|is not present|is still referenced|conflicts with)|\.?\s*(?:\n|$))/g
// The value of a data exception sits in the message between quotes, to the end of its line: after a colon
// ("invalid input syntax for type uuid: "x"", "date/time field value out of range: "x""), in "time zone "x" not
// recognized" and in "value "x" is out of range for type integer"
const QUOTED_AFTER_COLON =
  /((?:invalid|malformed|unrecognized)[^\n:"]*|[\w/ ]*out of range): "[^\n]*"/g
const QUOTED_TIME_ZONE = /time zone "[^\n]*"(?= not recognized)/g
const QUOTED_OUT_OF_RANGE = /value "[^\n]*"(?= is out of range)/g
const TEXT_WITH_VALUE = /[Kk]ey \(|invalid|malformed|unrecognized|out of range|time zone/

// The text of a row, a key or a value, with the values taken out
export function scrubRowText(text: string): string {
  if (!text.includes('Failing row contains (') && !TEXT_WITH_VALUE.test(text)) return text
  return text
    .replace(FAILING_ROW, `Failing row contains (${REDACTED})`)
    .replace(KEY_VALUE, (_match, columns: string) => `Key (${columns})=(${REDACTED})`)
    .replace(QUOTED_AFTER_COLON, (_match, lead: string) => `${lead}: "${REDACTED}"`)
    .replace(QUOTED_TIME_ZONE, `time zone "${REDACTED}"`)
    .replace(QUOTED_OUT_OF_RANGE, `value "${REDACTED}"`)
}

// A data exception (class 22) quotes the value that failed in its message in many shapes ("date/time field value
// out of range: "99/99/2020"", "time zone "x" not recognized"): in such a node every quoted text of its message and
// stack goes, to the end of the line, because a value can hold a quote itself
const DATA_EXCEPTION_STATE = /^22[0-9A-Z]{3}$/
const QUOTED_TEXT = /"[^\n]*"/g

function scrubQuotedText(text: string): string {
  return text.replace(QUOTED_TEXT, `"${REDACTED}"`)
}

function isDataException(node: Record<string, unknown>): boolean {
  return STATE_FIELDS.some(field => {
    const state = node[field]
    return typeof state === 'string' && DATA_EXCEPTION_STATE.test(state)
  })
}

function isDatabaseDataError(node: Record<string, unknown>): boolean {
  return STATE_FIELDS.some(field => {
    const state = node[field]
    return typeof state === 'string' && DATABASE_DATA_STATE.test(state)
  })
}

interface Scrub {
  nodes: number
  readonly path: WeakSet<object>
}

// An Error keeps message and stack out of Object.entries; the walk needs them, and `cause`
function plainOf(error: Error): Record<string, unknown> {
  const plain: Record<string, unknown> = {
    ...(error as unknown as Record<string, unknown>),
    name: error.name,
    message: error.message,
    stack: error.stack
  }
  if ('cause' in error) plain['cause'] = error.cause
  return plain
}

// What redactSecrets knows how to walk by its own shape: left to it, never rebuilt here
function isOpaque(value: object): boolean {
  if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return true
  if (value instanceof Set || value instanceof Map) return true
  if (typeof Headers !== 'undefined' && value instanceof Headers) return true
  const candidate = value as { on?: unknown; emit?: unknown; toJSON?: unknown }
  if (typeof candidate.on === 'function' && typeof candidate.emit === 'function') return true
  return !(value instanceof Error) && typeof candidate.toJSON === 'function'
}

// Only what changes is copied: a value with nothing to scrub comes back as it came (same reference)
function visit(value: unknown, depth: number, scrub: Scrub): unknown {
  // A string anywhere (`String(error)`, `error.message` under any key) is a text a row can be written in
  if (typeof value === 'string') return scrubRowText(value)
  if (typeof value !== 'object' || value === null || isOpaque(value)) return value
  // Fail closed: past a limit, or in a cycle, the value is not logged (it may hold the error that has the row)
  if (scrub.path.has(value)) return REDACTION_CIRCULAR
  if (depth >= REDACTION_MAX_DEPTH || scrub.nodes >= REDACTION_MAX_NODES) return REDACTION_TRUNCATED
  scrub.nodes += 1
  scrub.path.add(value)
  try {
    if (Array.isArray(value)) {
      const items = value.map(item => visit(item, depth + 1, scrub))
      return items.some((item, index) => item !== value[index]) ? items : value
    }
    const node = value instanceof Error ? plainOf(value) : (value as Record<string, unknown>)
    const fromDatabase = isDatabaseDataError(node)
    const quoting = isDataException(node)
    let changed = false
    const entries = Object.entries(node).map(([name, item]) => {
      let next: unknown
      if (VALUE_FIELDS.has(name) && fromDatabase) next = REDACTED
      else if (TEXT_FIELDS.has(name) && typeof item === 'string') {
        const text = scrubRowText(item)
        next = quoting ? scrubQuotedText(text) : text
      } else next = visit(item, depth + 1, scrub)
      if (next !== item) changed = true
      return [name, next] as const
    })
    // An error with nothing to scrub is returned as it is: redactSecrets reads it the way it always did
    return changed ? Object.fromEntries(entries) : value
  } catch {
    // A getter that throws: the value is not logged
    return REDACTION_TRUNCATED
  } finally {
    scrub.path.delete(value)
  }
}

// A copy of `value` where the DETAIL and WHERE of a database error (at any depth: the error, its `cause`, the
// `meta.driverAdapterError.cause` of Prisma) are replaced and the row text is taken out of every message and
// stack. The input is never changed.
export function scrubDatabaseErrors(value: unknown): unknown {
  return visit(value, 0, { nodes: 0, path: new WeakSet<object>() })
}
