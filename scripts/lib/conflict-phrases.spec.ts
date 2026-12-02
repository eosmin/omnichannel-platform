import {
  type ConflictCheckInput,
  countBareConflicts,
  findConflictPhraseProblems,
  findDebtGrowth,
  findUnlistedKindSenders
} from './conflict-phrases'

const input = (over: Partial<ConflictCheckInput> = {}): ConflictCheckInput => ({
  kinds: { AConflicts: ['taken'] },
  groups: { AConflicts: ['a.conflicts', 'b.conflicts'] },
  messages: {
    en: new Set(['a.conflicts.taken']),
    es: new Set(['b.conflicts.taken'])
  },
  kindDebt: [],
  sources: [],
  bareDebt: {},
  dynamicSenders: {},
  ...over
})

describe('findConflictPhraseProblems', () => {
  it('accepts a kind that has a phrase in one of its groups, in every locale', () => {
    expect(findConflictPhraseProblems(input())).toEqual([])
  })

  it('names the locale that has no phrase for a kind', () => {
    const problems = findConflictPhraseProblems(
      input({ messages: { en: new Set(['a.conflicts.taken']), es: new Set() } })
    )
    expect(problems).toEqual([
      'AConflicts.taken has no phrase in es (looked in a.conflicts, b.conflicts)'
    ])
  })

  it('does not look in the group of another object', () => {
    const problems = findConflictPhraseProblems(
      input({ messages: { en: new Set(['c.conflicts.taken']) } })
    )
    expect(problems).toHaveLength(1)
  })

  it('refuses an object of kinds that nobody said where to look for', () => {
    expect(findConflictPhraseProblems(input({ groups: {} }))).toEqual([
      'AConflicts is not listed with the message groups of its phrases'
    ])
  })

  it.each(['TAKEN', 'taken Twice', '1_taken', 'taken-twice'])(
    'refuses a kind the web could not turn into a message key: %j',
    value => {
      const problems = findConflictPhraseProblems(
        input({ kinds: { AConflicts: [value] }, messages: {} })
      )
      expect(problems).toEqual([`AConflicts.${value} is not a snake_case kind: the web ignores it`])
    }
  )

  it('reports a sender of a kind that is not a constant of kinds', () => {
    const sources = [{ file: 'a.ts', text: 'x({ conflict: ErrorCodes.A })' }]
    expect(findConflictPhraseProblems(input({ sources }))).toHaveLength(1)
  })

  it('lets a kind of the debt list have no phrase', () => {
    expect(
      findConflictPhraseProblems(
        input({ messages: { es: new Set() }, kindDebt: ['AConflicts.taken'] })
      )
    ).toEqual([])
  })

  it('refuses a debt entry that has its phrase now, or names no kind', () => {
    expect(
      findConflictPhraseProblems(input({ kindDebt: ['AConflicts.taken', 'AConflicts.gone'] }))
    ).toEqual([
      'AConflicts.taken is listed as debt but has its phrase: remove it from the list',
      'AConflicts.gone is listed as debt but is not a kind: remove it from the list'
    ])
  })

  it('asks the count of the refusals with no kind to be exactly the listed one', () => {
    const sources = [{ file: 'a.ts', text: "throw resourceConflict('x')" }]
    expect(findConflictPhraseProblems(input({ sources, bareDebt: { 'a.ts': 1 } }))).toEqual([])
    expect(findConflictPhraseProblems(input({ sources }))).toEqual([
      'a.ts: 1 conflicts with no kind, 0 listed (give the new one a kind and its phrase)'
    ])
    expect(findConflictPhraseProblems(input({ sources, bareDebt: { 'a.ts': 2 } }))).toEqual([
      'a.ts: 1 conflicts with no kind, 2 listed (lower the list)'
    ])
    expect(findConflictPhraseProblems(input({ bareDebt: { 'gone.ts': 1 } }))).toEqual([
      'gone.ts: 0 conflicts with no kind, 1 listed (lower the list)'
    ])
  })
})

describe('countBareConflicts', () => {
  it.each([
    "resourceConflict('x')",
    "resourceConflict('a conflict: (here)', { reason })",
    'resourceConflict(\n  message,\n  { from, to }\n)',
    'new PlatformException(ErrorCodes.RESOURCE_CONFLICT, m, 409)',
    'resourceConflict(`the ) ${name} conflict:`)',
    // the word alone is not a property: a variable named after what it holds
    "resourceConflict('x', { reason: conflict.reason })",
    "resourceConflict('x', { reason: conflict })",
    // only a property of the first level is the kind the web reads
    "resourceConflict('x', { detail: { conflict: AConflicts.TAKEN } })",
    // metadata that cannot be read here, or that has a kind only sometimes
    "resourceConflict('x', metadata)",
    "resourceConflict('x', { ...metadata })",
    "resourceConflict('x', a ? { from } : { from, conflict: AConflicts.TAKEN })",
    "errors.resourceConflict('x')",
    // the factory under another name, and code after a regex literal that holds a quote or a comment opener
    "import { resourceConflict as refuse } from './x'\nrefuse('x')",
    "const a = /`/; resourceConflict('x'); const b = `y`",
    "const a = /[/*]/; resourceConflict('x') /* z */",
    "new PlatformException(\n  ErrorCodes.RESOURCE_CONFLICT,\n  'x'\n)"
  ])('counts %j', text => {
    expect(countBareConflicts(text)).toBe(1)
  })

  it.each([
    "resourceConflict('x', { conflict: AConflicts.TAKEN })",
    "resourceConflict('x (y)', {\n  lines,\n  conflict: AConflicts.TAKEN\n})",
    'resourceConflict(message, { conflict })',
    'resourceConflict(`a ) in a template`, { conflict: AConflicts.TAKEN })',
    'resourceConflict(message, { from, to, conflict })',
    'resourceConflict(t(id), { conflict: AConflicts.TAKEN })',
    'resourceConflict(message, a ? { conflict: AConflicts.TAKEN } : { conflict: AConflicts.FULL })',
    'new PlatformException(ErrorCodes.RESOURCE_CONFLICT, m, 409, { conflict: A.B })',
    "// resourceConflict('x')",
    "import { resourceConflict } from './x'",
    'if (error.code === ErrorCodes.RESOURCE_CONFLICT) return'
  ])('does not count %j', text => {
    expect(countBareConflicts(text)).toBe(0)
  })
})

describe('findUnlistedKindSenders', () => {
  const found = (text: string, dynamic: Record<string, number> = {}): string[] =>
    findUnlistedKindSenders([{ file: 'a.ts', text }], dynamic)

  it.each([
    'resourceConflict(m, { conflict: ErrorCodes.SOMETHING_OPEN })',
    "resourceConflict(m, { conflict: 'typed_by_hand' })",
    'x({\n  conflict:\n    ErrorCodes.SOMETHING_OPEN\n})',
    "x({ conflict: a ? 'one' : 'two' })",
    "x({ conflict: a ? AConflicts.TAKEN : 'two' })",
    "const k = 'typed'; x({ conflict: k })",
    'const k = AConflicts.TAKEN; x({ conflict })',
    'const conflict = (m: string, kind: string) => resourceConflict(m, { conflict: kind })',
    'x({ conflict: undefined })',
    "x({ 'conflict': 'typed' })",
    'x({ conflict: AConflicts[name] })'
  ])('fails closed on a kind it cannot read as a constant of kinds: %j', text => {
    expect(found(text)).toEqual([
      'a.ts: 1 conflict kinds that are not a *Conflicts constant written there, 0 listed (write the constant; an error code goes as the code)'
    ])
  })

  it.each([
    'x({ conflict: AConflicts.TAKEN })',
    'x({ conflict: AConflicts.TAKEN as const })',
    'x({ conflict: a ? AConflicts.TAKEN : BConflicts.FULL })',
    "// resourceConflict(m, { conflict: 'an example' })",
    "/* x({ conflict: 'an example' }) */",
    "log.warn('version conflict:')",
    'interface A { conflict: string }',
    "x({ reason: 'conflict' })"
  ])('says nothing of %j', text => {
    expect(found(text)).toEqual([])
  })

  it('asks the listed dynamic senders to be exactly the ones that exist', () => {
    const helper = 'const f = (kind: Kind) => ({ conflict: kind })'
    expect(found(helper, { 'a.ts': 1 })).toEqual([])
    expect(found(helper, { 'a.ts': 2 })).toHaveLength(1)
    expect(found('', { 'gone.ts': 1 })).toEqual([
      'gone.ts: 0 conflict kinds that are not a *Conflicts constant written there, 1 listed (lower the list)'
    ])
  })
})

describe('findDebtGrowth', () => {
  const main = { kinds: ['AConflicts.old'], bare: { 'a.ts': 2 } }

  it('lets the debt stay as it is or go down', () => {
    expect(findDebtGrowth(main, main)).toEqual([])
    expect(findDebtGrowth(main, { kinds: [], bare: { 'a.ts': 1 } })).toEqual([])
    expect(findDebtGrowth(main, { kinds: [], bare: {} })).toEqual([])
  })

  it('refuses a kind, a file or a count that main does not have', () => {
    expect(
      findDebtGrowth(main, {
        kinds: ['AConflicts.old', 'AConflicts.new'],
        bare: { 'a.ts': 3, 'b.ts': 1 }
      })
    ).toEqual(['AConflicts.new', 'a.ts: 2 -> 3', 'b.ts: 0 -> 1'])
  })

  it('does not let one entry that went pay for another that came', () => {
    expect(findDebtGrowth(main, { kinds: ['AConflicts.new'], bare: { 'b.ts': 1 } })).toEqual([
      'AConflicts.new',
      'b.ts: 0 -> 1'
    ])
  })
})
