import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import {
  createSourceFile,
  forEachChild,
  isJsxAttribute,
  isJsxElement,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  type JsxAttribute,
  type JsxElement,
  type JsxOpeningLikeElement,
  type Node,
  ScriptKind,
  ScriptTarget,
  type SourceFile
} from 'typescript'

const WEB = resolve(__dirname, '../..')

const sources = (folder: string): string[] =>
  readdirSync(resolve(WEB, folder), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.tsx') && !name.endsWith('.spec.tsx'))
    .map(name => relative(WEB, join(WEB, folder, name)))

// What this reads is the source text of `className`: a class set in only one branch of a condition passes, and a
// `htmlFor` is followed only to an `id` written the same way in the same file.
// 44 px for a finger (min-h-11, min-h-12, h-11, h-14, size-11 or more), on an element whose height counts: an
// inline label ignores it
const TALL = /(?:pointer-coarse:(?:min-h|h|size)|(?<![\w:-])min-h)-(?:1[1-9]|[2-9]\d)\b/
const BOXED = /(?:^|[\s'"`])(?:flex|inline-flex|grid|inline-grid|block|inline-block)(?=$|[\s'"`])/

const attribute = (
  element: JsxOpeningLikeElement,
  name: string,
  file: SourceFile
): string | undefined =>
  element.attributes.properties
    .find((p): p is JsxAttribute => isJsxAttribute(p) && p.name.getText(file) === name)
    ?.initializer?.getText(file)

interface Found {
  where: string
  classes: string
  // `<Label>` is flex already (components/ui/label.tsx)
  flexByItself: boolean
}

// Every `<label>` (or `<Label>`) that wraps a checkbox or a radio, or names one by `htmlFor`
function labelsOfChoices(path: string, source: string): Found[] {
  const file = createSourceFile(path, source, ScriptTarget.Latest, true, ScriptKind.TSX)
  const choiceIds = new Set<string>()
  const labels: { node: JsxElement; wraps: boolean }[] = []
  const isChoice = (element: JsxOpeningLikeElement): boolean =>
    /^[Ii]nput$/.test(element.tagName.getText(file)) &&
    /checkbox|radio/i.test(attribute(element, 'type', file) ?? '')
  const holdsChoice = (node: Node): boolean =>
    ((isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) && isChoice(node)) ||
    (forEachChild(node, child => holdsChoice(child) || undefined) ?? false)
  const walk = (node: Node): void => {
    if ((isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) && isChoice(node)) {
      const id = attribute(node, 'id', file)
      if (id !== undefined) choiceIds.add(id)
    }
    if (isJsxElement(node) && /^[Ll]abel$/.test(node.openingElement.tagName.getText(file)))
      labels.push({ node, wraps: holdsChoice(node) })
    forEachChild(node, walk)
  }
  walk(file)
  return labels
    .filter(({ node, wraps }) => {
      const target = attribute(node.openingElement, 'htmlFor', file)
      return wraps || (target !== undefined && choiceIds.has(target))
    })
    .map(({ node }) => ({
      where: `${path}:${String(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)}`,
      classes: attribute(node.openingElement, 'className', file) ?? '',
      flexByItself: node.openingElement.tagName.getText(file) === 'Label'
    }))
}

const sized = ({ classes, flexByItself }: Found): boolean =>
  TALL.test(classes) && (flexByItself || BOXED.test(classes))

describe('the labels of checkboxes and radios', () => {
  const all = [...sources('app'), ...sources('components')].flatMap(path =>
    labelsOfChoices(path, readFileSync(resolve(WEB, path), 'utf8'))
  )

  it('are found: a scan that stops matching must not pass in silence', () => {
    expect(all.length).toBeGreaterThanOrEqual(80)
  })

  it('are all tall enough for a finger', () => {
    expect(all.filter(found => !sized(found)).map(found => found.where)).toEqual([])
  })

  it.each([
    [
      'wraps it, aligned to the start',
      '<label className="flex items-start"><input type="checkbox" /></label>'
    ],
    [
      'wraps it, centred',
      '<label className="flex items-center"><span><input type="radio" /></span></label>'
    ],
    ['names it by id', '<div><input id={a} type="checkbox" /><label htmlFor={a}>x</label></div>'],
    ['wraps the Input component', '<label className="flex"><Input type="checkbox" /></label>'],
    ['has a type chosen at run time', "<label><input type={one ? 'radio' : 'checkbox'} /></label>"],
    [
      'is inline, so the height does nothing',
      '<label className="pointer-coarse:min-h-11"><input type="checkbox" /></label>'
    ],
    [
      'is too short',
      '<label className="flex pointer-coarse:min-h-9"><input type="checkbox" /></label>'
    ]
  ])('are caught when a label %s', (_name, jsx) => {
    const found = labelsOfChoices('x.tsx', `const x = ${jsx}`)
    expect(found).toHaveLength(1)
    expect(found.every(sized)).toBe(false)
  })
})
