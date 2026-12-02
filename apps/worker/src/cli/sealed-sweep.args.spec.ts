import { parseSweepArgs } from './sealed-sweep.args'

describe('The arguments of the sealed sweep', () => {
  it('is a dry run of every organization unless asked to apply', () => {
    expect(parseSweepArgs(['--all'])).toEqual({
      ok: true,
      args: { organizations: 'all', apply: false, rotate: false }
    })
  })

  it('takes one organization or more, once each', () => {
    expect(parseSweepArgs(['--org', 'a', '--org', 'b', '--org', 'a', '--apply'])).toEqual({
      ok: true,
      args: { organizations: ['a', 'b'], apply: true, rotate: false }
    })
  })

  it('drops the separator pnpm may pass through', () => {
    expect(parseSweepArgs(['--', '--all', '--apply', '--rotate'])).toEqual({
      ok: true,
      args: { organizations: 'all', apply: true, rotate: true }
    })
  })

  it.each([
    ['nothing says which organizations', []],
    ['both a list and all of them', ['--all', '--org', 'a']],
    ['an organization without its id', ['--org']],
    ['a flag taken for an id', ['--org', '--apply']],
    ['an empty id', ['--org', '']],
    ['an unknown flag', ['--all', '--force']],
    ['a rotation that writes nothing', ['--all', '--rotate']],
    ['a rotation of one organization that writes nothing', ['--org', 'a', '--rotate']]
  ])('refuses %s', (_case, argv) => {
    expect(parseSweepArgs(argv)).toEqual({ ok: false, problem: expect.any(String) as string })
  })
})
