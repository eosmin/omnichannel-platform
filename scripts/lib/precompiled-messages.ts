// Compares what a message says when it is formatted from its ICU text and from the form that
// next-intl precompiles it to at build time (`experimental.messages.precompile`).

// The node types of the compiled form of icu-minify
const NodeTypes = { SELECT: 1, PLURAL: 2, SELECT_ORDINAL: 3, NUMBER: 4, DATE: 5, TIME: 6 } as const

const PLURAL_COUNTS = [0, 1, 2, 3, 4, 5, 11, 21, 101, 1_000_000, 1.5]
const PLAIN_NUMBERS = [0, 1, 1_234_567.891]
const UNKNOWN_BRANCH = 'a-branch-no-message-has'
// The combinations grow with each plural or select of a message: past this it says so
const MAX_VALUE_SETS = 5_000
const SAMPLE_TEXT = "Ana's <b>{x}</b> #"
const SAMPLE_DATE = new Date('2026-03-04T17:05:09Z')

export type Values = Record<string, unknown>
export type Format = (message: unknown, values: Values | undefined) => unknown
export interface Formatters {
  compile: (message: string) => unknown
  fromText: Format
  fromCompiled: Format
}

// The arguments of a message, their samples, and which of them choose a branch
type Arguments = Map<string, unknown[]>

function offer(found: Arguments, name: string, samples: unknown[]): void {
  found.set(name, [...new Set([...(found.get(name) ?? []), ...samples])])
}

// A tag keeps its name in what it writes, so that a lost or swapped tag shows
const tag =
  (name: string) =>
  (chunks: unknown): string =>
    `[${name}]${textOf(chunks)}[/${name}]`

function readNodes(nodes: unknown[], found: Arguments, selectors: Set<string>): void {
  for (const node of nodes) readNode(node, found, selectors)
}

// A branch of a select or a plural is a text, one node, or a list of nodes whose first is its type 0
function readBranch(branch: unknown, found: Arguments, selectors: Set<string>): void {
  if (Array.isArray(branch)) readNodes(branch, found, selectors)
}

function readNode(node: unknown, found: Arguments, selectors: Set<string>): void {
  if (!Array.isArray(node)) return
  const [name, type, detail] = node as unknown[]
  if (typeof name !== 'string') {
    readNodes(node, found, selectors)
    return
  }
  if (type === undefined) {
    offer(found, name, [SAMPLE_TEXT, ...PLAIN_NUMBERS])
  } else if (typeof type !== 'number' || type === 0) {
    found.set(name, [tag(name)])
    readNodes(node.slice(1), found, selectors)
  } else if (type === NodeTypes.NUMBER) {
    offer(found, name, PLAIN_NUMBERS)
  } else if (type === NodeTypes.DATE || type === NodeTypes.TIME) {
    offer(found, name, [SAMPLE_DATE])
  } else {
    const branches = detail as Record<string, unknown>
    const keys = Object.keys(branches)
    selectors.add(name)
    if (type === NodeTypes.SELECT) offer(found, name, [...keys, UNKNOWN_BRANCH])
    else {
      const exact = keys.filter(key => key.startsWith('=')).map(key => Number(key.slice(1)))
      offer(found, name, [...PLURAL_COUNTS, ...exact])
    }
    for (const branch of Object.values(branches)) readBranch(branch, found, selectors)
  }
}

// Every combination of the arguments that choose a branch, so that a branch nested in another is
// reached, and with each one every sample of the other arguments
export function valueSetsOf(compiled: unknown): (Values | undefined)[] {
  const found: Arguments = new Map()
  const selectors = new Set<string>()
  // A message is a text or a list of parts; `[["name"]]` and `["a ", ["name"]]` are both lists
  if (Array.isArray(compiled)) readNodes(compiled, found, selectors)
  if (found.size === 0) return [undefined]
  const others = [...found].filter(([name]) => !selectors.has(name))
  const rounds = Math.max(1, ...others.map(([, samples]) => samples.length))
  const combinations = [...selectors].reduce(
    (count, name) => count * (found.get(name)?.length ?? 1),
    rounds
  )
  if (combinations > MAX_VALUE_SETS) {
    throw new Error(`${combinations} combinations of values, more than ${MAX_VALUE_SETS}`)
  }
  let chosen: Values[] = [{}]
  for (const name of selectors) {
    const samples = found.get(name) ?? []
    chosen = chosen.flatMap(set => samples.map(sample => ({ ...set, [name]: sample })))
  }
  return chosen.flatMap(set =>
    Array.from({ length: rounds }, (_, round) => ({
      ...set,
      ...Object.fromEntries(
        others.map(([name, samples]) => [name, samples[round % samples.length]])
      )
    }))
  )
}

// Precompiled, `t.raw` answers with the compiled form and not the text, so no call may be written.
// A translator is a `t` or a `t` with a capitalized suffix (`tAll`, `tBulk`)
export function findRawCalls(files: readonly { file: string; text: string }[]): string[] {
  return files.flatMap(({ file, text }) =>
    text
      .split('\n')
      .flatMap((line, index) =>
        /\bt(?:[A-Z]\w*)?\.raw\(/.test(line) ? [`${file}:${index + 1}`] : []
      )
  )
}

function textOf(output: unknown): string {
  return Array.isArray(output) ? output.map(textOf).join('') : String(output)
}

function outcome(format: Format, message: unknown, values: Values | undefined): string {
  try {
    return textOf(format(message, values))
  } catch (error) {
    return `threw ${error instanceof Error ? error.message : String(error)}`
  }
}

function leaves(node: Record<string, unknown>, path: string[] = []): [string, unknown][] {
  return Object.entries(node).flatMap(([key, value]) => {
    const next = [...path, key]
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? leaves(value as Record<string, unknown>, next)
      : [[next.join('.'), value] as [string, unknown]]
  })
}

export function findPrecompileDifferences(
  messages: Record<string, unknown>,
  { compile, fromText, fromCompiled }: Formatters
): { compared: number; differences: string[] } {
  const differences: string[] = []
  let compared = 0
  for (const [key, message] of leaves(messages)) {
    if (typeof message !== 'string') {
      differences.push(`${key}: only texts can be precompiled`)
      continue
    }
    let compiled: unknown
    try {
      // As the loader writes it into the module
      compiled = JSON.parse(JSON.stringify(compile(message))) as unknown
    } catch (error) {
      differences.push(`${key}: does not compile (${String(error)})`)
      continue
    }
    let sets: (Values | undefined)[]
    try {
      sets = valueSetsOf(compiled)
    } catch (error) {
      differences.push(`${key}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    for (const values of sets) {
      compared += 1
      const before = outcome(fromText, message, values)
      const after = outcome(fromCompiled, compiled, values)
      if (before !== after || before.startsWith('threw ')) {
        differences.push(
          `${key} ${JSON.stringify(values) ?? ''}: ${JSON.stringify(before)} became ${JSON.stringify(after)}`
        )
      }
    }
  }
  return { compared, differences }
}
