// The arguments of `pnpm sealed:sweep`. Nothing is assumed: which organizations must be said, writing must be asked for.
export interface SweepArgs {
  organizations: 'all' | string[]
  apply: boolean
  // The re-seal of a rotation of the key for the credentials too, not only the binding
  rotate: boolean
}

export type ParsedSweepArgs = { ok: true; args: SweepArgs } | { ok: false; problem: string }

export const SWEEP_USAGE =
  'usage: sealed-sweep (--all | --org <id> [--org <id>]) [--apply [--rotate]]'

const refused = (problem: string): ParsedSweepArgs => ({ ok: false, problem })

export function parseSweepArgs(argv: readonly string[]): ParsedSweepArgs {
  const ids = new Set<string>()
  let all = false
  let apply = false
  let rotate = false
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--') continue
    if (flag === '--all') all = true
    else if (flag === '--apply') apply = true
    else if (flag === '--rotate') rotate = true
    else if (flag === '--org') {
      const id = argv[(i += 1)]
      if (id === undefined || id === '' || id.startsWith('--')) return refused('--org needs an id')
      ids.add(id)
    } else return refused('unknown argument')
  }
  if (all === ids.size > 0) return refused('say either --all or --org <id>')
  if (rotate && !apply) return refused('--rotate writes: it needs --apply')
  return { ok: true, args: { organizations: all ? 'all' : [...ids], apply, rotate } }
}
