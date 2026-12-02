import {
  findPrecompileDifferences,
  findRawCalls,
  type Formatters,
  valueSetsOf
} from './precompiled-messages'

// "Compiled" here is the text itself unless a test says otherwise: the real libraries are run by
// the script, these specs hold what the comparison reports
const same: Formatters = {
  compile: message => message,
  fromText: message => message,
  fromCompiled: message => message
}

describe('findPrecompileDifferences', () => {
  it('compares every text of every namespace', () => {
    const result = findPrecompileDifferences({ a: { b: 'one', c: 'two' }, d: 'three' }, same)
    expect(result).toEqual({ compared: 3, differences: [] })
  })

  it('reports a message that says something else once compiled', () => {
    const { differences } = findPrecompileDifferences(
      { a: { b: 'one' } },
      { ...same, fromCompiled: () => 'uno' }
    )
    expect(differences).toEqual(['a.b : "one" became "uno"'])
  })

  it('reports a message that throws both ways: equal is not enough', () => {
    const fail = (): never => {
      throw new Error('boom')
    }
    const { differences } = findPrecompileDifferences(
      { a: 'x' },
      { ...same, fromText: fail, fromCompiled: fail }
    )
    expect(differences).toHaveLength(1)
  })

  it('reports a message that does not compile and a value that is not a text', () => {
    const { differences } = findPrecompileDifferences(
      { a: '{"x"}', b: ['list'] },
      {
        ...same,
        compile: () => {
          throw new Error('MALFORMED_ARGUMENT')
        }
      }
    )
    expect(differences).toEqual([
      'a: does not compile (Error: MALFORMED_ARGUMENT)',
      'b: only texts can be precompiled'
    ])
  })
})

describe('valueSetsOf', () => {
  it('asks for no values when the message has no argument', () => {
    expect(valueSetsOf('plain')).toEqual([undefined])
  })

  it('covers every branch of a select, also the ones inside it and an unknown one', () => {
    const compiled = [['kind', 1, { a: ['A ', ['name']], other: 'O' }]]
    const sets = valueSetsOf(compiled)
    expect(new Set(sets.map(set => set?.kind))).toEqual(
      new Set(['a', 'other', 'a-branch-no-message-has'])
    )
    expect(sets[0]).toHaveProperty('name')
  })

  it('counts a plural with the exact cases of the message', () => {
    const sets = valueSetsOf([['n', 2, { '=7': 'seven', other: [0, ' things'] }]])
    expect(sets.map(set => set?.n)).toEqual(expect.arrayContaining([0, 1, 2, 7]))
  })

  // `<b>#</b>` inside a plural compiles to a tag whose child is the node type 0
  it('reads a tag whose first child is the number of a plural', () => {
    const sets = valueSetsOf([['n', 2, { other: [['b', 0]] }]])
    expect(sets[0]?.b).toEqual(expect.any(Function))
  })

  it('formats a branch nested in another with every case of both', () => {
    const compiled = [['a', 1, { x: [['b', 1, { y: 'Y', other: 'O' }]], other: 'P' }]]
    const pairs = new Set(valueSetsOf(compiled).map(set => `${String(set?.a)},${String(set?.b)}`))
    expect(pairs).toContain('x,y')
    expect(pairs).toContain('x,other')
    expect(pairs.size).toBe(9)
  })

  it('gives the arguments inside a branch every sample in every branch', () => {
    const sets = valueSetsOf([['s', 1, { a: [['x', 4], ' ', ['y']], other: 'o' }]])
    const under = (name: string): number =>
      new Set(sets.filter(set => set?.s === 'a').map(set => set?.[name])).size
    expect(under('x')).toBe(3)
    expect(under('y')).toBe(4)
  })

  it('gives a tag a function that keeps its name', () => {
    const [set] = valueSetsOf([['strong', 'text']])
    const strong = set?.strong as (chunks: unknown) => string
    expect(strong(['te', 'xt'])).toBe('[strong]text[/strong]')
  })
})

describe('the limits of the check', () => {
  const plural = (name: string): unknown[] => [name, 2, { other: 'o' }]

  it('names the message whose branches are too many instead of running out of memory', () => {
    const { differences } = findPrecompileDifferences(
      { a: { huge: 'x' } },
      { ...same, compile: () => ['a', 'b', 'c', 'd', 'e'].map(plural) }
    )
    expect(differences).toEqual([expect.stringMatching(/^a\.huge: .*combinations/)])
  })

  it('finds a call that reads a message raw, which precompiled gives its compiled form', () => {
    const files = [
      { file: 'a.tsx', text: "const x = t.raw('k')\nString.raw`x`" },
      { file: 'b.tsx', text: "tAll.raw('k'); t('raw'); format.raw(1)" }
    ]
    expect(findRawCalls(files)).toEqual(['a.tsx:1', 'b.tsx:1'])
  })
})
