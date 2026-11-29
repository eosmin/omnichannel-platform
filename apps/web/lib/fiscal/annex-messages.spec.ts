import { FiscalAnnexNotices, FiscalAnnexRefusals } from '@platform/core/domain'

import en from '../../messages/en.json'
import es from '../../messages/es.json'

import { AnnexFailureKinds } from './annex-error'

type Tree = { [key: string]: Tree | string }
type Annexes = { notices: Tree; refused: Tree; failures: Tree }

const annexesOf = (messages: unknown): Annexes =>
  (messages as { finance: { fiscal: { annexes: Annexes } } }).finance.fiscal.annexes

const LANGUAGES: readonly (readonly [string, Annexes])[] = [
  ['en', annexesOf(en)],
  ['es', annexesOf(es)]
]

// The screen reads a text per code it knows. A code with no text would show the path of its key: a new refusal, notice or failure is
// obliged to bring its words in both languages, or this spec fails
describe.each(LANGUAGES)('the texts of the annexes in %s', (_language, annexes) => {
  const missing = (group: Tree, codes: readonly string[]): string[] =>
    codes.filter(code => typeof group[code] !== 'string' || group[code] === '')

  it('has a text for every refusal the api can give', () => {
    expect(missing(annexes.refused, Object.values(FiscalAnnexRefusals))).toEqual([])
  })

  it('has a text for every notice the api can count', () => {
    expect(missing(annexes.notices, Object.values(FiscalAnnexNotices))).toEqual([])
  })

  it('has a text for every failure the screen tells apart, but the generic one and the refusal', () => {
    const kinds = Object.values(AnnexFailureKinds).filter(
      kind => kind !== AnnexFailureKinds.OTHER && kind !== AnnexFailureKinds.REFUSED
    )
    expect(missing(annexes.failures, kinds)).toEqual([])
  })

  it('has no text for a code that does not exist', () => {
    const refusals: readonly string[] = Object.values(FiscalAnnexRefusals)
    const notices: readonly string[] = Object.values(FiscalAnnexNotices)
    const own = [
      'title',
      'generic',
      'firstIds',
      'oneAtATime',
      'whatToDo',
      'purchasesLink',
      'whatToDoExcludedSubject',
      'excludedSubjectLink'
    ]
    expect(Object.keys(annexes.notices).filter(key => !notices.includes(key))).toEqual([])
    expect(
      Object.keys(annexes.refused).filter(key => !refusals.includes(key) && !own.includes(key))
    ).toEqual([])
  })
})
