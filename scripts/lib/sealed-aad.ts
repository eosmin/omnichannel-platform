// The ratchet of the seals that carry no associated data (Step 7.3-S18). A value sealed without the data is a format 1 value and stays one in
// silence, so every call that seals without it is frozen in a baseline, per file, that can only shrink: a new call must pass its data
// (`sealedAad`), and a call that was bound lowers its line (`pnpm validate:sealed-aad --update-down`).
// It is a brake, not a border: an alias of the cipher, a call that passes `undefined` as the data, and a direct `encrypt()` are not counted. The border is the
// constraint on the column that the last PR of the step adds (format 2 only) and the refusal of format 1 by the readers.
import {
  createSourceFile,
  forEachChild,
  isCallExpression,
  isPropertyAccessExpression,
  type Node,
  ScriptTarget
} from 'typescript'

import type { Baseline, Counts } from './channel-agnostic'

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
    if (
      isCallExpression(node) &&
      isPropertyAccessExpression(node.expression) &&
      SEALING_CALLS.has(node.expression.name.text) &&
      node.arguments.length < 2
    ) {
      code += 1
    }
    forEachChild(node, visit)
  }
  visit(file)
  return { code, comment: 0 }
}

export type { Baseline, Counts }
