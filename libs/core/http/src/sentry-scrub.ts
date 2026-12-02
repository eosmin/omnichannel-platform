import type * as Sentry from '@sentry/nestjs'

import { ApiRoutes, InfraRoutes, PluginApiRoutes } from '@platform/core/api'
import { HTTP_SPAN_OP_PREFIX, isRecord, scrubSecretText, scrubUrl } from '@platform/core/domain'
import { scrubRowText } from '@platform/core/logger'

// Everything that leaves for Sentry is built from what is allowed, never cleaned of what is known to be bad: a url holds ids, tokens, file
// names and search texts, and a new route or a new SDK attribute must not leak until somebody notices.

// The share of the traces that is kept; the sampler decides by itself, so the SDK is told here what it was
export const TRACES_SAMPLE_RATE = 0.1
const SAMPLE_RATE_ATTRIBUTE = 'sentry.sample_rate'

type StreamedSpan = Parameters<NonNullable<Sentry.NodeOptions['beforeSendSpan']>>[0]

const PLACEHOLDER = ':id'
const UNKNOWN_SPAN = 'span'
const REMOVED_URL = '[url]'
const REMOVED_KEY = '[key]'
const REMOVED_SECRET = '[redacted]'

const segmentsOf = (path: string): string[] => path.split('/').filter(segment => segment !== '')

function collectSegments(value: unknown, found: Set<string>): void {
  if (typeof value === 'string') {
    for (const segment of segmentsOf(value)) found.add(segment)
  } else if (typeof value === 'function') {
    const route = value as (...args: string[]) => unknown
    collectSegments(route(...Array.from({ length: route.length }, () => PLACEHOLDER)), found)
  } else if (isRecord(value)) {
    for (const nested of Object.values(value)) collectSegments(nested, found)
  }
}

// The fixed words of the routes of the platform: any other segment of a path is a value
let knownSegments: Set<string> | undefined
function routeWords(): Set<string> {
  if (knownSegments === undefined) {
    const found = new Set(['api', 'v1'])
    for (const routes of [ApiRoutes, PluginApiRoutes, InfraRoutes]) collectSegments(routes, found)
    for (const word of found) if (word.startsWith(':') || word.startsWith('*')) found.delete(word)
    knownSegments = found
  }
  return knownSegments
}

// The path of a url with every value replaced; no host, no query, no fragment
export function safePath(url: string): string {
  const withoutOrigin = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  const path = withoutOrigin.split(/[?#]/, 1)[0] ?? ''
  const words = routeWords()
  return `/${segmentsOf(path)
    .map(segment => (words.has(segment) ? segment : PLACEHOLDER))
    .join('/')}`
}

const METHOD = /^[A-Z]{3,7}$/
// "GET /a/b?c" as "GET /a/:id"; what does not look like a method and a url is not kept at all
function safeRequestName(name: string): string {
  const [first = '', second] = name.split(' ')
  if (!METHOD.test(first)) return UNKNOWN_SPAN
  return second === undefined ? first : `${first} ${safePath(second)}`
}

// A field leaves when it is listed and its value has the shape listed for it; what has not is as if it was not there
type Rule = (value: unknown) => unknown
type Rules = Readonly<Record<string, Rule>>

const like =
  (pattern: RegExp): Rule =>
  value =>
    typeof value === 'string' && pattern.test(value) ? value : undefined
const oneOf =
  (...values: string[]): Rule =>
  value =>
    typeof value === 'string' && values.includes(value) ? value : undefined
const number: Rule = value => (Number.isFinite(value) ? value : undefined)
const boolean: Rule = value => (typeof value === 'boolean' ? value : undefined)
// Code of the platform and of its libraries, which the repository shows anyway
const code: Rule = value => (typeof value === 'string' ? value : undefined)
const codeLines: Rule = value =>
  Array.isArray(value) && value.every(line => typeof line === 'string') ? value : undefined
const each =
  (rules: Rules): Rule =>
  value =>
    Array.isArray(value) ? value.map(item => pick(item, rules)) : undefined
const shaped =
  (rules: Rules): Rule =>
  value =>
    isRecord(value) ? pick(value, rules) : undefined

function pick(source: unknown, rules: Rules): Record<string, unknown> {
  if (!isRecord(source)) return {}
  return Object.fromEntries(
    Object.entries(rules).flatMap(([key, rule]) => {
      const value = rule(source[key])
      return value === undefined ? [] : [[key, value]]
    })
  )
}

const HEX_32 = like(/^[0-9a-f]{32}$/)
const HEX_16 = like(/^[0-9a-f]{16}$/)
// Short names the SDK writes: "http.server", "internal_error", "auto.http.nestjs.global_filter"
const LABEL_PATTERN = /^[a-z][\w.-]{0,63}$/i
const LABEL = like(LABEL_PATTERN)
// A class, a module or a function: no space, no "=", no "@", no quote
const IDENTIFIER = like(/^[\w$./:-]{1,200}$/)
// What the machine says about itself: "Apple M2 Pro", "v24.1.0", "2026-01-02T03:04:05.000Z", "America/El_Salvador"
const MACHINE = like(/^[\w .,:+/()-]{0,100}$/)
// A processor model writes its clock after an "@"
const CPU_MODEL = like(/^[\w .,:+/()@-]{0,100}$/)
const machine: Rule = value => number(value) ?? boolean(value) ?? MACHINE(value)
const machineFields = (...keys: string[]): Rule =>
  shaped(Object.fromEntries(keys.map(key => [key, machine])))
const LEVEL = oneOf('fatal', 'error', 'warning', 'log', 'info', 'debug')

// What a span or the trace of an event may say. Not here, on purpose: url.*, headers, addresses, bucket, statements and messaging bodies.
const SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  'sentry.op',
  'sentry.origin',
  'sentry.source',
  'sentry.sample_rate',
  'sentry.sample_rand',
  'sentry.exclusive_time',
  'sentry.segment.id',
  'sentry.sdk.name',
  'sentry.sdk.version',
  'sentry.sdk.integrations',
  'sentry.release',
  'sentry.environment',
  'sentry.trace_lifecycle',
  'http.request.method',
  'http.method',
  'http.response.status_code',
  'http.status_code',
  'http.request.body.size',
  'http.response.body.size',
  'db.system',
  'db.system.name',
  'db.operation.name'
])

// Listed by their name; the two that say what a span is are checked by their value too
const SHAPED_ATTRIBUTES: ReadonlySet<string> = new Set(['sentry.op', 'sentry.origin'])
function allowedAttributes(data: unknown): Record<string, unknown> {
  if (!isRecord(data)) return {}
  return Object.fromEntries(
    Object.entries(data).filter(([key, attribute]) => {
      if (!SPAN_ATTRIBUTES.has(key)) return false
      if (!SHAPED_ATTRIBUTES.has(key)) return true
      return LABEL(isRecord(attribute) ? attribute['value'] : attribute) !== undefined
    })
  )
}

// A class and its method: what the framework instrumentation of Nest names a span after
const CODE_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/

const attributeValue = (attribute: unknown): unknown =>
  isRecord(attribute) ? attribute['value'] : attribute

// "process <queue>": the queues are constants of the platform
const QUEUE_ORIGIN = 'auto.queue.nestjs.bullmq'
const QUEUE_SPAN = /^process [\w-]{1,100}$/

// A span name comes from the code only for the framework; every other one can hold a value
function safeSpanName(name: string, op: unknown, origin: unknown): string {
  if (typeof op !== 'string') return UNKNOWN_SPAN
  if (typeof origin === 'string' && origin.includes('.nestjs') && CODE_NAME.test(name)) return name
  if (origin === QUEUE_ORIGIN && QUEUE_SPAN.test(name)) return name
  if (op === `${HTTP_SPAN_OP_PREFIX}.client`) return safeRequestName(name.split(' ', 1)[0] ?? '')
  if (op.startsWith(HTTP_SPAN_OP_PREFIX)) return safeRequestName(name)
  return LABEL_PATTERN.test(op) ? op : UNKNOWN_SPAN
}

// A throw here would send the span as it was, so a span that cannot be read leaves with nothing
export function scrubSpan(span: StreamedSpan): StreamedSpan {
  try {
    const attributes = span.attributes
    span.name = safeSpanName(
      span.name,
      attributeValue(attributes?.['sentry.op']),
      attributeValue(attributes?.['sentry.origin'])
    )
    const kept = allowedAttributes(attributes)
    if (SAMPLE_RATE_ATTRIBUTE in kept)
      kept[SAMPLE_RATE_ATTRIBUTE] = { type: 'double', value: TRACES_SAMPLE_RATE }
    span.attributes = kept
    delete span.links
  } catch {
    span.name = UNKNOWN_SPAN
    span.attributes = {}
    delete span.links
  }
  return span
}

// Only the calls made over http: a console line, a query or any other trail can say anything
const HTTP_BREADCRUMBS: ReadonlySet<string> = new Set(['http', 'fetch', 'node.fetch', 'undici'])
const method = like(METHOD)
const BREADCRUMB_DATA: Rules = {
  method,
  'http.method': method,
  'http.request.method': method,
  status_code: number,
  'http.response.status_code': number
}
const BREADCRUMB: Rules = {
  category: value => (typeof value === 'string' && HTTP_BREADCRUMBS.has(value) ? value : undefined),
  type: oneOf('http', 'default'),
  level: LEVEL,
  timestamp: number
}

export function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null {
  const kept = pick(breadcrumb, BREADCRUMB)
  if (kept['category'] === undefined) return null
  return { ...kept, data: pick(breadcrumb.data, BREADCRUMB_DATA) }
}

// What an error says is in its first lines. The two scrubbers before the cut have their own bounds; the patterns after it never see more
const MAX_TEXT = 4000
// A storage key ends in the name a customer gave to a file, which may hold spaces: it goes up to the end of the quote or of the line
const STORAGE_KEY = /(?:stores|users|organizations)\/[0-9a-f-]{8,}\/[^"'`\n]*/gi

const URL_IN_TEXT = /(["'`]?)\b[a-z][a-z0-9+.-]{0,20}:\/\/(\S+)/gi
const CLOSING = /["'`][,.;:)\]}]{0,5}$/
// A credential after its name, however it is quoted or spaced: what follows on that line goes with it
const NAMED_SECRET =
  /(?!(?<=unexpected )token: [{}[\]():;,<>] in JSON at position \d+(?![^\n]))(passw(?:or)?d|secret|token|authorization|api[-_]?key|cookie)["']?[ \t]{0,5}[:=].*/gi

// The text of an error stays (it is what says what broke), without urls, storage keys, secrets in paths or the row of a constraint
function safeText(text: string): string {
  // Rows and secrets first, over the whole text: a cut or a replaced url would take away what says where a value ends
  const cleaned = scrubSecretText(scrubRowText(text))
    .replace(NAMED_SECRET, `$1: ${REMOVED_SECRET}`)
    .slice(0, MAX_TEXT)
    .replace(URL_IN_TEXT, (_match, quote: string, rest: string) => {
      // The quote that opened it is given back where it closes, with the punctuation after it; everything else goes
      const closing = quote === '' ? '' : (CLOSING.exec(rest)?.[0] ?? '')
      return `${quote}${REMOVED_URL}${closing.startsWith(quote) ? closing : ''}`
    })
    .replace(STORAGE_KEY, REMOVED_KEY)
  // Each word, and then each path inside a word: one that is quoted or follows a "=" does not start its word
  return cleaned
    .replace(/\S+/g, word => scrubUrl(word))
    .replace(/\/[^\s"'`=()]+/g, path => scrubUrl(path))
}

// The header of an envelope can carry whatever a caller put in `baggage`: only these leave, and the ones that are ours are set by us
const HEX_ID = /^[0-9a-f]{32}$/
const NUMBER = /^\d+(?:\.\d+)?(?:e-\d+)?$/
export function safeTraceHeader(
  trace: Record<string, unknown>,
  own: { publicKey: string | undefined; environment: string; release: string | undefined }
): Record<string, string> {
  const { trace_id, sampled, sample_rate, sample_rand, org_id } = trace
  const matches = (value: unknown, pattern: RegExp): value is string =>
    typeof value === 'string' && pattern.test(value)
  return {
    environment: own.environment,
    ...(own.publicKey !== undefined && { public_key: own.publicKey }),
    ...(own.release !== undefined && { release: own.release }),
    ...(matches(trace_id, HEX_ID) && { trace_id }),
    ...(matches(sampled, /^(?:true|false)$/) && { sampled }),
    ...(sample_rate !== undefined && { sample_rate: String(TRACES_SAMPLE_RATE) }),
    ...(matches(sample_rand, NUMBER) && { sample_rand }),
    ...(matches(org_id, /^\d+$/) && { org_id })
  }
}

// Not the user agent: it is free text of whoever calls
export const REPORTED_REQUEST_HEADERS: readonly string[] = ['content-type', 'content-length']

// The media type alone: a parameter can name a file
const mediaType: Rule = value =>
  typeof value === 'string'
    ? like(/^[\w.+-]{1,60}\/[\w.+-]{1,100}$/)(value.split(';', 1)[0]?.trim())
    : undefined
const HEADERS: Rules = { 'content-type': mediaType, 'content-length': like(/^\d{1,15}$/) }

// Our own ids, which tie a report to a store, a person and a line of the log: kept only when they are what they say
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NO_STORE = 'none'
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

function safeOwnIds(event: Sentry.ErrorEvent, safe: Sentry.ErrorEvent): void {
  const userId = event.user?.id
  if (isId(userId)) safe.user = { id: userId }
  const storeId = event.tags?.['store_id']
  if (storeId === NO_STORE || isId(storeId)) safe.tags = { store_id: storeId }
  const context = event.contexts?.['request']
  if (!isRecord(context)) return
  const { method, url, correlationId } = context
  safe.contexts = {
    ...safe.contexts,
    request: {
      ...(typeof method === 'string' && METHOD.test(method) && { method }),
      ...(typeof url === 'string' && { url: safePath(url) }),
      ...(isId(correlationId) && { correlationId })
    }
  }
}

function safeRequest(request: unknown): Sentry.Event['request'] {
  if (!isRecord(request)) return undefined
  const { url, headers } = request
  return {
    ...pick(request, { method }),
    ...(typeof url === 'string' && { url: safePath(url) }),
    ...(isRecord(headers) && {
      headers: pick(
        Object.fromEntries(
          Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
        ),
        HEADERS
      ) as Record<string, string>
    })
  }
}

const CONTEXTS: Rules = {
  runtime: machineFields('name', 'version'),
  os: machineFields('name', 'version', 'build', 'kernel_version'),
  app: machineFields('app_start_time', 'app_memory', 'free_memory'),
  device: shaped({
    arch: machine,
    boot_time: machine,
    memory_size: machine,
    free_memory: machine,
    processor_count: machine,
    processor_frequency: machine,
    cpu_description: CPU_MODEL
  }),
  culture: machineFields('locale', 'timezone'),
  cloud_resource: machineFields('cloud.provider', 'cloud.region', 'cloud.platform'),
  trace: shaped({
    trace_id: HEX_32,
    span_id: HEX_16,
    parent_span_id: HEX_16,
    op: LABEL,
    status: LABEL,
    origin: LABEL,
    data: value => allowedAttributes(value)
  })
}

const FRAME: Rules = {
  filename: code,
  abs_path: code,
  function: code,
  module: code,
  platform: code,
  lineno: number,
  colno: number,
  in_app: boolean,
  context_line: code,
  pre_context: codeLines,
  post_context: codeLines,
  debug_id: LABEL,
  instruction_addr: LABEL,
  addr_mode: LABEL
}
const EXCEPTION: Rules = {
  type: IDENTIFIER,
  module: IDENTIFIER,
  // Which error caused which, and what caught it
  mechanism: shaped({
    type: LABEL,
    handled: boolean,
    synthetic: boolean,
    exception_id: number,
    parent_id: number,
    source: like(/^[\w.[\]]{1,64}$/)
  }),
  stacktrace: shaped({ frames: each(FRAME) }),
  value: value => (typeof value === 'string' ? safeText(value) : undefined)
}

// A class and a method, a route or a call over http; a sentence is not kept at all
function safeTransaction(transaction: string): string | undefined {
  if (transaction.includes(' ')) return safeRequestName(transaction)
  if (transaction.startsWith('/')) return safePath(transaction)
  return CODE_NAME.test(transaction) ? transaction : undefined
}

// What the SDK itself writes about the program, not about what it was doing
const sdkOwn: Rule = value => value
const EVENT: Rules = {
  event_id: HEX_32,
  timestamp: number,
  level: LEVEL,
  platform: LABEL,
  environment: code,
  release: code,
  dist: code,
  sdk: sdkOwn,
  modules: sdkOwn,
  debug_meta: sdkOwn,
  transaction_info: shaped({
    source: oneOf('custom', 'url', 'route', 'view', 'component', 'task')
  })
}

// What is not in this list is not sent: user, extra, tags, the body, the query string and whatever a later SDK adds
function safeEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const request = safeRequest(event.request)
  const { transaction, message, exception, sdkProcessingMetadata } = event
  const safe = pick(event, EVENT) as unknown as Sentry.ErrorEvent
  safe.type = event.type
  if (request !== undefined) safe.request = request
  const name = typeof transaction === 'string' ? safeTransaction(transaction) : undefined
  if (name !== undefined) safe.transaction = name
  if (typeof message === 'string') safe.message = safeText(message)
  if (exception !== undefined)
    safe.exception = { values: (exception.values ?? []).map(value => pick(value, EXCEPTION)) }
  safe.contexts = pick(event.contexts, CONTEXTS) as NonNullable<Sentry.ErrorEvent['contexts']>
  safeOwnIds(event, safe)
  safe.breadcrumbs = (event.breadcrumbs ?? []).flatMap(
    breadcrumb => scrubBreadcrumb(breadcrumb) ?? []
  )
  // The trace of the envelope header is read from here; the request the SDK keeps beside it is not sent on
  const trace = sdkProcessingMetadata?.['dynamicSamplingContext']
  if (trace !== undefined) safe.sdkProcessingMetadata = { dynamicSamplingContext: trace }
  return safe
}

// A hook that throws would drop the report, or send it as it was: what cannot be read leaves only the fact of it
export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  try {
    return safeEvent(event)
  } catch {
    return {
      type: undefined,
      ...(event.event_id !== undefined && { event_id: event.event_id }),
      level: 'error',
      message: 'an error report could not be cleaned'
    }
  }
}
