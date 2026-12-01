// The ratchet of the seals that carry no associated data (Step 7.3-S18). A value sealed without the data is a format 1 value and stays one in
// silence, so every call that seals without it is frozen in a baseline, per file, that can only shrink: a new call must pass its data
// (`sealedAad`), and a call that was bound lowers its line (`pnpm validate:sealed-aad --update-down`).
// The readers have the same brake (Step 7.3-S18, PR 3-C): a value of a bound column opens only with its data (`aad`), and a reader that leaves
// it out opens a format 2 value never, or a format 1 value in silence. `countOpensWithoutData` counts them with the same arithmetic and its own baseline.
// It is a brake, not a border: an alias of the cipher and a direct `encrypt()` are not counted. The border is the
// constraint on the column that the last PR of the step adds (format 2 only) and the refusal of format 1 by the readers.
import {
  type CallExpression,
  createSourceFile,
  type Expression,
  forEachChild,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isAsExpression,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSpreadElement,
  isStringLiteralLike,
  isVoidExpression,
  type Node,
  ScriptTarget,
  SyntaxKind
} from 'typescript'

import type { Baseline, Counts } from './channel-agnostic'

// The calls that open a sealed value, and the number of arguments that reach the data: `openRotating(sealed, aad)`, `openText(sealed, aad)`,
// `openTextRotating(sealed, aad)`, `cipher.open(sealed, aad)` and the `open` of the dependencies of an export (`deps.open(sealed, aad)`),
// `this.openCredentials(sealed, kind, ref, aad)` of the fiscal documents and `openSealed(cipher, logger, sealed, kind, ref, quiet, aad)`.
const OPENING_METHODS: ReadonlyMap<string, number> = new Map([
  ['openRotating', 2],
  ['openTextRotating', 2],
  ['openText', 2],
  ['openCredentials', 4],
  // The raw `decrypt(payload, key, aad)` of the cipher: a helper that calls it without data hides a reader (`dsr-intake`)
  ['decrypt', 3],
  // `decryptRotating(sealed, key, previousKey, aad)` of the intake of the data requests, a helper that wraps it
  ['decryptRotating', 4]
])
// A bare `open` is also `window.open` and `fs.open`: it counts only on a receiver that names a cipher or the dependencies of an export
const OPEN_RECEIVER = /^(deps|dependencies|[a-z]*(cipher|crypto|encryptor))$/i
const OPEN_ARGUMENTS = 2
const OPENING_FUNCTIONS: ReadonlyMap<string, number> = new Map([['openSealed', 7]])

const SEALING_CALLS: ReadonlySet<string> = new Set(['seal', 'sealText'])

const SCANNED_ROOTS = ['apps/', 'libs/']
const SCANNED_EXTENSIONS = /\.(ts|tsx|mts|cts)$/
const EXCLUDED =
  /(\.(spec|test|stories)\.[cm]?[jt]sx?$)|(^|\/)(tests?|__tests__|__mocks__|generated)\/|^apps\/[^/]+-e2e\/|(^|\/)dev-fixtur/
// The cipher itself defines the calls
const OWN_FILES = /^libs\/core\/crypto\/src\//

export function isScanned(file: string): boolean {
  return (
    SCANNED_ROOTS.some(root => file.startsWith(root)) &&
    SCANNED_EXTENSIONS.test(file) &&
    !EXCLUDED.test(file) &&
    !OWN_FILES.test(file)
  )
}

// The calls of `.seal(` and `.sealText(` that pass one argument at most (no data to bind), found in the syntax tree: a comment, a string or
// a template that names the call is not one, and the commas of a generic, a nested call or an object are not arguments. `comment` is always 0:
// the shape is the one of the other ratchets so that they share their arithmetic.
export function countSealsWithoutData(source: string): Counts {
  const file = createSourceFile('source.ts', source, ScriptTarget.Latest, true)
  let code = 0
  const visit = (node: Node): void => {
    if (isCallExpression(node) && isSealingCall(node.expression) && withoutData(node)) code += 1
    forEachChild(node, visit)
  }
  visit(file)
  return { code, comment: 0 }
}

// `x.seal`, `x?.seal` and `x['seal']`
function isSealingCall(callee: Expression): boolean {
  if (isPropertyAccessExpression(callee)) return SEALING_CALLS.has(callee.name.text)
  return (
    isElementAccessExpression(callee) &&
    isStringLiteralLike(callee.argumentExpression) &&
    SEALING_CALLS.has(callee.argumentExpression.text)
  )
}

// The literal `undefined`, `null` or `void 0`: no data, written out
function isNoData(node: Expression | undefined): boolean {
  if (node === undefined) return false
  const inner = unwrap(node)
  return (
    (isIdentifier(inner) && inner.text === 'undefined') ||
    inner.kind === SyntaxKind.NullKeyword ||
    isVoidExpression(inner)
  )
}

// `(x)`, `x!` and `x as T` are the same value
function unwrap(node: Expression): Expression {
  let current = node
  while (
    isParenthesizedExpression(current) ||
    isNonNullExpression(current) ||
    isAsExpression(current)
  ) {
    current = current.expression
  }
  return current
}

// No second argument, or a second one that is no data written out
function withoutData(call: CallExpression): boolean {
  return call.arguments.length < 2 || isNoData(call.arguments[1])
}

// The calls that open a sealed value (see OPENING_METHODS) with no data argument, or with the literal `undefined` as the data. `comment` is 0 as above.
// `deps.open(x.sellerEncrypted)` and `cipher.openRotating(row.sellerEncrypted)` count; a spread argument could carry the data and is not counted.
export function countOpensWithoutData(source: string): Counts {
  const file = createSourceFile('source.ts', source, ScriptTarget.Latest, true)
  let code = 0
  const visit = (node: Node): void => {
    if (isCallExpression(node)) {
      const needed = argumentsToData(node.expression)
      if (needed !== undefined && lacksArgument(node, needed)) code += 1
    }
    forEachChild(node, visit)
  }
  visit(file)
  return { code, comment: 0 }
}

function nameOf(callee: Expression): string | undefined {
  if (isPropertyAccessExpression(callee)) return callee.name.text
  if (isElementAccessExpression(callee) && isStringLiteralLike(callee.argumentExpression))
    return callee.argumentExpression.text
  return isIdentifier(callee) ? callee.text : undefined
}

// The receiver's own name: `this.cipher` is `cipher`, `deps` is `deps`
function receiverName(callee: Expression): string | undefined {
  const receiver = isPropertyAccessExpression(callee)
    ? callee.expression
    : isElementAccessExpression(callee)
      ? callee.expression
      : undefined
  if (receiver === undefined) return undefined
  const named = unwrap(receiver)
  if (isIdentifier(named)) return named.text
  return isPropertyAccessExpression(named) ? named.name.text : undefined
}

// How many arguments the call needs to reach its data; undefined when it is not a call that opens
function argumentsToData(callee: Expression): number | undefined {
  const name = nameOf(callee)
  if (name === undefined) return undefined
  if (isIdentifier(callee)) return OPENING_FUNCTIONS.get(name) ?? OPENING_METHODS.get(name)
  if (name === 'open') {
    const receiver = receiverName(callee)
    return receiver !== undefined && OPEN_RECEIVER.test(receiver) ? OPEN_ARGUMENTS : undefined
  }
  return OPENING_METHODS.get(name)
}

function lacksArgument(call: CallExpression, needed: number): boolean {
  if (call.arguments.some(isSpreadElement)) return false
  return call.arguments.length < needed || isNoData(call.arguments[needed - 1])
}

// The readers that do not REFUSE format 1 (Step 7.3-S18, PR 4). A reader of a bound column passes `REFUSE_FORMAT_1` (the options argument after the data):
// anything else (no options, `ACCEPT_FORMAT_1`, a literal, a variable) counts, and is frozen per file in its own baseline that can only shrink. The
// sites that must open a format 1 value (the sweeps that bind what was stored, the columns still pending, a job already queued) are those entries.
// `deps.open(...)` and `openSealed(...)` are not counted: the first is a dependency whose implementation is counted where it opens, and the
// second refuses inside. A spread argument could carry the options and is not counted.
const REFUSE_OPTIONS_AT: ReadonlyMap<string, number> = new Map([
  ['openRotating', 3],
  ['openTextRotating', 3],
  ['openText', 3],
  ['decrypt', 4],
  // The intake helper takes no options at all: every call counts until it is given one
  ['decryptRotating', Number.POSITIVE_INFINITY]
])
const REFUSE_CONSTANT = 'REFUSE_FORMAT_1'

export function countOpensWithoutRefuse(source: string): Counts {
  const file = createSourceFile('source.ts', source, ScriptTarget.Latest, true)
  let code = 0
  const visit = (node: Node): void => {
    if (isCallExpression(node) && !node.arguments.some(isSpreadElement)) {
      const at = refuseArgumentOf(node.expression)
      if (at !== undefined && !refuses(node.arguments[at - 1])) code += 1
    }
    forEachChild(node, visit)
  }
  visit(file)
  return { code, comment: 0 }
}

// The position (1-based) of the options argument of a call that opens, or undefined when it is not one that takes options
function refuseArgumentOf(callee: Expression): number | undefined {
  const name = nameOf(callee)
  if (name === undefined) return undefined
  if (name === 'open') {
    const receiver = receiverName(callee)
    // `cipher.open(sealed, aad, options)`; `deps.open` is not a cipher
    return receiver !== undefined && /^[a-z]*(cipher|crypto|encryptor)$/i.test(receiver)
      ? 3
      : undefined
  }
  return REFUSE_OPTIONS_AT.get(name)
}

function refuses(argument: Expression | undefined): boolean {
  if (argument === undefined) return false
  const inner = unwrap(argument)
  return isIdentifier(inner) && inner.text === REFUSE_CONSTANT
}

export type { Baseline, Counts }
