import {
  EXCLUDED_SUBJECT_LINE_KINDS,
  ExcludedSubjectConflicts,
  ExcludedSubjectProblems
} from '@platform/core/domain'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { ProblemCodes } from './excluded-subject-form'

type Tree = { [key: string]: Tree | string }
type Messages = { problems: Tree; conflicts: Tree; rules: Tree; lines: { kinds: Tree } }

const of = (messages: unknown): Messages =>
  (messages as { finance: { purchases: { excludedSubject: Messages } } }).finance.purchases
    .excludedSubject

const LANGUAGES: readonly (readonly [string, Messages])[] = [
  ['en', of(en)],
  ['es', of(es)]
]

// The screen reads a text per code it knows: a code with no text would show the path of its key
describe.each(LANGUAGES)('the texts of the purchases from excluded subjects in %s', (_l, texts) => {
  const missing = (group: Tree, codes: readonly string[]): string[] =>
    codes.filter(code => typeof group[code] !== 'string' || group[code] === '')

  it('has a text for every problem of the form', () => {
    expect(missing(texts.problems, Object.values(ProblemCodes))).toEqual([])
  })

  it('has a text for every conflict the api can name', () => {
    expect(missing(texts.conflicts, Object.values(ExcludedSubjectConflicts))).toEqual([])
  })

  it('has a text for every rule of the provider the api can name', () => {
    expect(missing(texts.rules, Object.values(ExcludedSubjectProblems))).toEqual([])
  })

  it('has a text for every kind of concept', () => {
    expect(missing(texts.lines.kinds, EXCLUDED_SUBJECT_LINE_KINDS)).toEqual([])
  })
})
