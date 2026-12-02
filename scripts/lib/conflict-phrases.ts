// A 409 that says nothing more than its code reads "someone changed it at the same time", which is false
// for a duplicate, a limit or a state. These checks keep every kind the api can name tied to a phrase of the web.

export interface SourceFile {
  file: string
  text: string
}

export interface ConflictCheckInput {
  // Name of the `*Conflicts` object -> its values
  kinds: Record<string, readonly string[]>
  // Name of the object -> the message groups where the web looks for the phrase
  groups: Record<string, readonly string[]>
  // Locale -> flat message keys
  messages: Record<string, ReadonlySet<string>>
  // `Object.kind` entries that have no phrase yet
  kindDebt: readonly string[]
  sources: readonly SourceFile[]
  // File -> how many of its conflicts name no kind
  bareDebt: Record<string, number>
}

// The same shape the web accepts as a message key (apps/web/lib/error-message.ts)
const KIND = /^[a-z][a-z0-9_]*$/

// Comments and the content of strings: neither a parenthesis nor the word `conflict` inside them counts
const NOISE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g
const blank = (text: string): string =>
  text.replace(NOISE, found => (found.startsWith('/') ? '' : "''"))

const CONFLICT_CALL =
  /\bresourceConflict\(|\bnew PlatformException\(\s*(?=ErrorCodes\.RESOURCE_CONFLICT\b)/g

// Comments only: here the strings are what is looked for
const uncomment = (text: string): string =>
  text.replace(NOISE, found => (found.startsWith('/') ? '' : found))

// The arguments of a call, from the character after its opening parenthesis to the one that closes it
function argumentsAt(text: string, start: number): string {
  let depth = 1
  let end = start
  for (; end < text.length && depth > 0; end++) {
    if (text[end] === '(') depth++
    else if (text[end] === ')') depth--
  }
  return text.slice(start, end - 1)
}

export function countBareConflicts(source: string): number {
  const text = blank(source)
  let bare = 0
  for (const call of text.matchAll(CONFLICT_CALL)) {
    const args = argumentsAt(text, call.index + call[0].length)
    // the property, written out or shorthand: the word alone is not a kind
    if (!/[{,]\s*conflict\s*[:,}]/.test(args)) bare++
  }
  return bare
}

export function findUnlistedKindSenders(sources: readonly SourceFile[]): string[] {
  return sources
    .filter(({ text }) => /[{,]\s*conflict:\s*(?:ErrorCodes\.|['"`])/.test(uncomment(text)))
    .map(
      ({ file }) =>
        `${file}: a conflict kind must come from a *Conflicts constant (an error code goes as the code)`
    )
}

function kindProblems(input: ConflictCheckInput): string[] {
  const problems: string[] = []
  const unused = new Set(input.kindDebt)
  for (const [object, values] of Object.entries(input.kinds)) {
    const groups = input.groups[object]
    if (groups === undefined) {
      problems.push(`${object} is not listed with the message groups of its phrases`)
      continue
    }
    for (const value of values) {
      const name = `${object}.${value}`
      if (!KIND.test(value)) {
        problems.push(`${name} is not a snake_case kind: the web ignores it`)
        continue
      }
      const missing = Object.entries(input.messages)
        .filter(([, keys]) => !groups.some(group => keys.has(`${group}.${value}`)))
        .map(([locale]) => locale)
      const listed = unused.delete(name)
      if (listed && missing.length === 0)
        problems.push(`${name} is listed as debt but has its phrase: remove it from the list`)
      if (!listed && missing.length > 0)
        problems.push(
          `${name} has no phrase in ${missing.join(', ')} (looked in ${groups.join(', ') || 'no group'})`
        )
    }
  }
  for (const name of unused)
    problems.push(`${name} is listed as debt but is not a kind: remove it from the list`)
  return problems
}

function bareProblems({ sources, bareDebt }: ConflictCheckInput): string[] {
  const found = new Map(sources.map(({ file, text }) => [file, countBareConflicts(text)]))
  return [...new Set([...found.keys(), ...Object.keys(bareDebt)])].flatMap(file => {
    const count = found.get(file) ?? 0
    const listed = bareDebt[file] ?? 0
    if (count === listed) return []
    const advice = count > listed ? 'give the new one a kind and its phrase' : 'lower the list'
    return [`${file}: ${count} conflicts with no kind, ${listed} listed (${advice})`]
  })
}

export function findConflictPhraseProblems(input: ConflictCheckInput): string[] {
  return [...kindProblems(input), ...findUnlistedKindSenders(input.sources), ...bareProblems(input)]
}

export interface ConflictDebt {
  kinds: readonly string[]
  bare: Record<string, number>
}

// What `next` owes that `previous` did not: the lists only shrink, and a paid entry buys no new one
export function findDebtGrowth(previous: ConflictDebt, next: ConflictDebt): string[] {
  const owed = new Set(previous.kinds)
  return [
    ...next.kinds.filter(kind => !owed.has(kind)),
    ...Object.entries(next.bare).flatMap(([file, count]) => {
      const before = previous.bare[file] ?? 0
      return count > before ? [`${file}: ${before} -> ${count}`] : []
    })
  ]
}
