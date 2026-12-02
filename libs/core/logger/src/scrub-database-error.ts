import {
  REDACTED,
  REDACTION_CIRCULAR,
  REDACTION_MAX_DEPTH,
  REDACTION_MAX_NODES,
  REDACTION_MAX_TEXT,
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

// Every pattern below runs on each string that is logged, so none may take more than linear time: no quantifier
// nests in another, a gap between words is bounded, and the values that run "to the end of the line" are found by
// a scan that looks at each line once (`scrubQuotedValues`), not by a pattern that backtracks from every start.

// The row runs to the end of the text, or to the first frame of a stack: a value can hold a ")" or a line break,
// and a cut that stops early would leave the rest of the row in the line. The frame is written on one line
// (`[ \t]`, never `\s`, which would walk over every line break that follows).
const FAILING_ROW = /Failing row contains \([\s\S]*?(?=\n[ \t]+at[ \t]|$)/g
// Key (columns)=(values) followed by what Postgres says next; "conflicts with existing key" is the exclusion
// constraint. A column can be an expression: lower(email). The end of the values is found by a scan
// (`scrubKeyValues`): a lazy pattern that cannot find its end would try again from every "Key (".
const KEY_START = /[Kk]ey \(((?:[^()]|\([^()]*\))*)\)=\(/g
const KEY_END =
  / (?:already exists|is not present|is still referenced|conflicts with)|\.?[ \t]*(?:\n|$)/y
// The value of a data exception sits in the message between quotes, to the end of its line: after a colon
// ("invalid input syntax for type uuid: "x"", "date/time field value out of range: "x""), in "time zone "x" not
// recognized" and in "value "x" is out of range for type integer"
const QUOTE_ANCHOR =
  /(?:(?:invalid|malformed|unrecognized)[^\n:"]{0,80}|out of range): "|(time zone ")|(value ")/g
const ZONE_END = '" not recognized'
const RANGE_END = '" is out of range'
const TEXT_WITH_VALUE = /[Kk]ey \(|invalid|malformed|unrecognized|out of range|time zone/
// The longest text that is read; what is past it is not logged
const MAX_SCRUBBED_TEXT = REDACTION_MAX_TEXT

// The values of a key: up to the first ")" that Postgres follows with its next words, or to the end of the text
// when there is none (the values are not kept, never left half cut)
function scrubKeyValues(text: string): string {
  KEY_START.lastIndex = 0
  let out = ''
  let copied = 0
  for (let key = KEY_START.exec(text); key !== null; key = KEY_START.exec(text)) {
    let end = text.indexOf(')', KEY_START.lastIndex)
    while (end !== -1) {
      KEY_END.lastIndex = end + 1
      if (KEY_END.test(text)) break
      end = text.indexOf(')', end + 1)
    }
    const closed = end !== -1
    out += `${text.slice(copied, key.index)}Key (${key[1] ?? ''})=(${REDACTED}${closed ? ')' : ''}`
    copied = closed ? end + 1 : text.length
    KEY_START.lastIndex = copied
  }
  return copied === 0 ? text : out + text.slice(copied)
}

// Where every `needle` starts, found once for the whole text (a search from each line would read it all again)
function positionsOf(text: string, needle: string): number[] {
  const found: number[] = []
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) found.push(at)
  return found
}

// The first position of `positions` that is `from` or later (the positions are in order)
function firstFrom(positions: number[], from: number): number {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((positions[middle] ?? 0) < from) low = middle + 1
    else high = middle
  }
  return positions[low] ?? -1
}

// The last position of `positions` that starts before `limit`; the lines come in order, so the cursor only advances
function lastBefore(positions: number[], cursor: { at: number }, limit: number): number {
  while (cursor.at + 1 < positions.length && (positions[cursor.at + 1] ?? limit) < limit)
    cursor.at += 1
  return positions[cursor.at] ?? -1
}

// The values that sit between quotes after an anchor, up to the last closing quote of their line. Each line is
// measured once, so a text of any shape costs the length of the text. A value whose closing quote is not on its
// line (a line break inside the value, a quote that is never closed) is cut to the next quote, or to the end of
// the text: what cannot be told is not kept. `cut` says the text was read only up to a limit, so an anchor of
// "time zone" or "value" that lost its ending to the cut is not kept either.
function scrubQuotedValues(text: string, cut: boolean): string {
  QUOTE_ANCHOR.lastIndex = 0
  const zoneEnds = positionsOf(text, ZONE_END)
  const rangeEnds = positionsOf(text, RANGE_END)
  const zoneCursor = { at: -1 }
  const rangeCursor = { at: -1 }
  let out = ''
  let copied = 0
  let lineEnd = -1
  let lastQuote = -1
  let lastZoneEnd = -1
  let lastRangeEnd = -1
  for (let anchor = QUOTE_ANCHOR.exec(text); anchor !== null; anchor = QUOTE_ANCHOR.exec(text)) {
    const open = anchor.index + anchor[0].length
    if (open > lineEnd) {
      const newline = text.indexOf('\n', open)
      lineEnd = newline === -1 ? text.length : newline
      lastQuote = text.lastIndexOf('"', lineEnd - 1)
      lastZoneEnd = lastBefore(zoneEnds, zoneCursor, lineEnd)
      lastRangeEnd = lastBefore(rangeEnds, rangeCursor, lineEnd)
    }
    const withEnding = anchor[1] !== undefined || anchor[2] !== undefined
    let close =
      anchor[1] !== undefined ? lastZoneEnd : anchor[2] !== undefined ? lastRangeEnd : lastQuote
    if (close < open) {
      // The ending is not on the line: it is the next one of the text (a line break inside the value). An anchor
      // with no ending at all is plain text, unless the cut took the ending away
      const ending = withEnding
        ? firstFrom(anchor[1] !== undefined ? zoneEnds : rangeEnds, lineEnd)
        : -1
      if (withEnding && ending === -1 && !(cut && lineEnd === text.length)) continue
      const next = withEnding ? ending : text.indexOf('"', lineEnd)
      close = next === -1 ? text.length : next
    }
    out += `${text.slice(copied, open)}${REDACTED}`
    copied = close
    QUOTE_ANCHOR.lastIndex = close + 1
  }
  return copied === 0 && out === '' ? text : out + text.slice(copied)
}

// The text of a row, a key or a value, with the values taken out. A text past the limit is read up to it and
// the rest is not kept.
export function scrubRowText(text: string): string {
  if (text.length > MAX_SCRUBBED_TEXT) {
    return `${scrubText(text.slice(0, MAX_SCRUBBED_TEXT), true)}${REDACTION_TRUNCATED}`
  }
  return scrubText(text, false)
}

function scrubText(text: string, cut: boolean): string {
  // A text the limit cut always passes: the cut can take away the words that tell a value from plain text
  if (!cut && !text.includes('Failing row contains (') && !TEXT_WITH_VALUE.test(text)) return text
  const row = text.replace(FAILING_ROW, `Failing row contains (${REDACTED})`)
  return scrubQuotedValues(scrubKeyValues(row), cut)
}

// A data exception (class 22) quotes the value that failed in its message in many shapes ("date/time field value
// out of range: "99/99/2020"", "time zone "x" not recognized"): in such a node every quoted text of its message and
// stack goes, to the end of the line, because a value can hold a quote itself
const DATA_EXCEPTION_STATE = /^22[0-9A-Z]{3}$/

// Each quoted text goes to the last quote of its line; a quote that is not closed on its line starts a value that
// runs to the next quote, or to the end of the text. One pass, a line is measured once.
function scrubQuotedText(text: string): string {
  let out = ''
  let copied = 0
  let open = text.indexOf('"')
  while (open !== -1) {
    const newline = text.indexOf('\n', open)
    const lineEnd = newline === -1 ? text.length : newline
    const lastQuote = text.lastIndexOf('"', lineEnd - 1)
    const close =
      lastQuote > open
        ? lastQuote
        : (() => {
            const next = text.indexOf('"', lineEnd)
            return next === -1 ? text.length : next
          })()
    out += `${text.slice(copied, open)}"${REDACTED}"`
    copied = Math.min(close + 1, text.length)
    open = text.indexOf('"', copied)
  }
  return copied === 0 ? text : out + text.slice(copied)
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
