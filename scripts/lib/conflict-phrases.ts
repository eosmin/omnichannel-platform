// A 409 that says nothing more than its code reads "someone changed it at the same time", which is false
// for a duplicate, a limit or a state. These checks keep every kind the api can name tied to a phrase of the web.
import * as ts from 'typescript'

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
  // File -> how many kinds it sends that are not written there (a typed helper), each reviewed
  dynamicSenders: Record<string, number>
}

// The same shape the web accepts as a message key (apps/web/lib/error-message.ts)
const KIND = /^[a-z][a-z0-9_]*$/

// The sources are read with the compiler's parser: what is a comment, a string or a property is not guessed
const parse = (source: string): ts.SourceFile =>
  ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true)

function walk(node: ts.Node, visit: (found: ts.Node) => void): void {
  visit(node)
  ts.forEachChild(node, child => walk(child, visit))
}

// What the expression is without the parentheses and type assertions around it
function bare(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
    ? bare(node.expression)
    : node
}

const isConflictName = (name: ts.PropertyName): boolean =>
  (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'conflict'

// The web reads `metadata.conflict` and nothing deeper; metadata that cannot be read here, or that holds a kind only
// on one branch, has none
function hasKind(metadata: ts.Expression | undefined): boolean {
  if (metadata === undefined) return false
  const node = bare(metadata)
  if (ts.isConditionalExpression(node)) return hasKind(node.whenTrue) && hasKind(node.whenFalse)
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.some(property => property.name !== undefined && isConflictName(property.name))
  )
}

const FACTORY = 'resourceConflict'

export function countBareConflicts(source: string): number {
  const file = parse(source)
  const factories = new Set([FACTORY])
  walk(file, node => {
    if (ts.isImportSpecifier(node) && node.propertyName?.getText() === FACTORY)
      factories.add(node.name.text)
  })
  let count = 0
  walk(file, node => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name
        : node.expression
      if (ts.isIdentifier(callee) && factories.has(callee.text) && !hasKind(node.arguments[1]))
        count++
    }
    if (
      ts.isNewExpression(node) &&
      node.expression.getText() === 'PlatformException' &&
      node.arguments?.[0]?.getText() === 'ErrorCodes.RESOURCE_CONFLICT' &&
      !hasKind(node.arguments[3])
    )
      count++
  })
  return count
}

// `XConflicts.Y` written there, or a choice between two of them
function isWrittenKind(value: ts.Expression): boolean {
  const node = bare(value)
  if (ts.isConditionalExpression(node))
    return isWrittenKind(node.whenTrue) && isWrittenKind(node.whenFalse)
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text.endsWith('Conflicts')
  )
}

function countUnreadKinds(source: string): number {
  let count = 0
  walk(parse(source), node => {
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'conflict') count++
    if (
      ts.isPropertyAssignment(node) &&
      isConflictName(node.name) &&
      !isWrittenKind(node.initializer)
    )
      count++
  })
  return count
}

// Files whose count differs from the listed one, in either direction
function countProblems(
  sources: readonly SourceFile[],
  listed: Record<string, number>,
  count: (text: string) => number,
  what: string,
  more: string
): string[] {
  const found = new Map(sources.map(({ file, text }) => [file, count(text)]))
  return [...new Set([...found.keys(), ...Object.keys(listed)])].flatMap(file => {
    const here = found.get(file) ?? 0
    const allowed = listed[file] ?? 0
    if (here === allowed) return []
    const advice = here > allowed ? more : 'lower the list'
    return [`${file}: ${here} ${what}, ${allowed} listed (${advice})`]
  })
}

// Fails closed: a kind that is not written where it is sent cannot be matched with a phrase
export function findUnlistedKindSenders(
  sources: readonly SourceFile[],
  dynamic: Record<string, number>
): string[] {
  return countProblems(
    sources,
    dynamic,
    countUnreadKinds,
    'conflict kinds that are not a *Conflicts constant written there',
    'write the constant; an error code goes as the code'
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

export function findConflictPhraseProblems(input: ConflictCheckInput): string[] {
  return [
    ...kindProblems(input),
    ...findUnlistedKindSenders(input.sources, input.dynamicSenders),
    ...countProblems(
      input.sources,
      input.bareDebt,
      countBareConflicts,
      'conflicts with no kind',
      'give the new one a kind and its phrase'
    )
  ]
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

export type GitRun = (args: readonly string[]) => {
  status: number | null
  stdout: string
  stderr: string
  error?: Error | undefined
}

export type DebtOfMain = { debt: ConflictDebt; skipped?: never } | { skipped: string; debt?: never }

const isDebt = (value: unknown): value is ConflictDebt => {
  const debt = value as Partial<ConflictDebt> | null
  return Array.isArray(debt?.kinds) && typeof debt.bare === 'object' && debt.bare !== null
}

// The lists as the merge base with main has them. Fails closed: only a base without the file (or, outside CI, no main
// at all) is not compared, and that is said. Any other trouble of git throws: a silent skip would let a list rise
export function readDebtOfMain(git: GitRun, file: string, requireMain: boolean): DebtOfMain {
  const run = (...args: string[]): string => {
    const { status, stdout, stderr, error } = git(args)
    if (status !== 0 || error !== undefined)
      throw new Error(`git ${args.join(' ')} failed: ${error?.message ?? stderr.trim()}`)
    return stdout.trim()
  }
  const ref = ['origin/main', 'main'].find(
    candidate => git(['rev-parse', '--verify', '--quiet', candidate]).status === 0
  )
  const found = ref === undefined ? undefined : git(['merge-base', ref, 'HEAD'])
  if (found === undefined || found.status !== 0) {
    const reason = 'cannot find main to compare the conflict debt with (fetch-depth 0?)'
    if (requireMain) throw new Error(reason)
    return { skipped: `the conflict debt was not compared: ${reason}` }
  }
  const base = found.stdout.trim()
  // Asked apart from `show`, whose failure for a missing file reads like any other in the words of git
  if (run('ls-tree', '--name-only', base, '--', file) === '')
    return { skipped: `the conflict debt was not compared: the base has no ${file} yet` }
  const text = run('show', `${base}:${file}`)
  let debt: unknown
  try {
    debt = JSON.parse(text)
  } catch {
    debt = undefined
  }
  if (!isDebt(debt)) throw new Error(`${file} of ${base} is not the lists of the conflict debt`)
  return { debt }
}
