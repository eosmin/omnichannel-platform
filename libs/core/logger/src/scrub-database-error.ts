import { REDACTED } from '@platform/core/domain'

// A constraint of the database (SQLSTATE class 23) or a data exception (class 22) puts the row or the value
// that failed in the DETAIL of its error: "Failing row contains (...)", "Key (col)=(value) already exists".
// That is customer data, and the log is not where it belongs. What operations need (code, constraint, table,
// column, schema, routine, the name of the column in a key) stays.
const DATABASE_DATA_STATE = /^(?:22|23)[0-9A-Z]{3}$/

// pg names its SQLSTATE `code`; the driver adapter of Prisma names it `originalCode` (its own `code` is Pxxxx)
const STATE_FIELDS: readonly string[] = ['code', 'originalCode']
const DETAIL_FIELD = 'detail'
// The fields that carry text a row can be written in
const TEXT_FIELDS: ReadonlySet<string> = new Set(['message', 'stack', 'originalMessage'])

// How deep a wrapped error is followed, and how many nodes one line may cost
const SCRUB_MAX_DEPTH = 12
const SCRUB_MAX_NODES = 2000

// The row runs to the end of the text, or to the first frame of a stack: a value can hold a ")" or a line break,
// and a cut that stops early would leave the rest of the row in the line
const FAILING_ROW = /Failing row contains \([\s\S]*?(?=\n\s+at\s|$)/g
// Key (columns)=(values) followed by what Postgres says next. A column can be an expression: lower(email).
const KEY_VALUE =
  /Key \(((?:[^()]|\([^()]*\))*)\)=\([\s\S]*?\)(?= (?:already exists|is not present|is still referenced|conflicts with)|\.?\s*(?:\n|$))/g

// The text of a row or a key, with the values taken out
export function scrubRowText(text: string): string {
  if (!text.includes('Failing row contains (') && !text.includes('Key (')) return text
  return text
    .replace(FAILING_ROW, `Failing row contains (${REDACTED})`)
    .replace(KEY_VALUE, (_match, columns: string) => `Key (${columns})=(${REDACTED})`)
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

function visit(value: unknown, depth: number, scrub: Scrub): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return value
  if (scrub.path.has(value) || depth >= SCRUB_MAX_DEPTH || scrub.nodes >= SCRUB_MAX_NODES)
    return value
  scrub.nodes += 1
  scrub.path.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1, scrub))
    const node = value instanceof Error ? plainOf(value) : (value as Record<string, unknown>)
    const fromDatabase = isDatabaseDataError(node)
    return Object.fromEntries(
      Object.entries(node).map(([name, item]) => {
        if (name === DETAIL_FIELD && fromDatabase) return [name, REDACTED]
        if (TEXT_FIELDS.has(name) && typeof item === 'string') return [name, scrubRowText(item)]
        return [name, visit(item, depth + 1, scrub)]
      })
    )
  } catch {
    // A getter that throws costs this value, never the line; redactSecrets decides what is left of it
    return value
  } finally {
    scrub.path.delete(value)
  }
}

// A copy of `value` where the DETAIL of a database error (at any depth: the error, its `cause`, the
// `meta.driverAdapterError.cause` of Prisma) is replaced and the row text is taken out of every message and stack.
// The input is never changed.
export function scrubDatabaseErrors(value: unknown): unknown {
  return visit(value, 0, { nodes: 0, path: new WeakSet<object>() })
}
