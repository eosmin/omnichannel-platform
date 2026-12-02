import { type RememberedKeyState, RememberedKeyStates } from '@platform/core/crypto'

import type { SweepArgs } from './sealed-sweep.args'
import { describeFailure } from './sealed-sweep.failure'

// What one pass of one of the two re-seal services did for one organization. Counts only.
export interface SweepPass {
  scanned: number
  // Values that opened with the current key already
  current: number
  // By column, what is still stored without its binding (the credentials only)
  pendingBinding?: Record<string, number>
  resealed: number
  masked: number
  // Receivers whose masked copy could not be calculated, by code
  maskFailed: Record<string, number>
  conflicts: number
  failed: Record<string, number>
  truncated: boolean
}

// 0: nothing is left and nothing failed. 1: something is left or a value failed. 2: it could not do its work.
export type SweepExit = 0 | 1 | 2

export interface SweepPorts {
  // `SEALED_BINDING_ENABLED` in the environment of THIS command
  switchOn: boolean
  previousKey: boolean
  // Whether the database the verdict counts is the one the passes write to; asked before the first write
  sameDatabase: () => Promise<boolean>
  // Audit entries this process could not write
  auditLost: () => number
  // What the platform remembered of the key; asked only while a previous key is held
  deployedKey: () => Promise<RememberedKeyState>
  organizationPages: () => AsyncIterable<string[]> | Iterable<string[]>
  organizationExists: (organizationId: string) => Promise<boolean>
  organizationCount: () => Promise<number>
  credentials: (organizationId: string, rotate: boolean) => Promise<SweepPass>
  fiscal: (organizationId: string) => Promise<SweepPass>
  // What is left in the database, counted apart from what the passes say they did
  verdict: () => Promise<SweepExit>
  write: (line: string) => void
}

const worst = (a: SweepExit, b: SweepExit): SweepExit => (a > b ? a : b)

// Why a run with a previous key is refused: never a key, never a fingerprint
const KEY_REFUSALS: Record<Exclude<RememberedKeyState, 'current'>, string> = {
  previous:
    'the platform remembers CREDENTIALS_ENCRYPTION_KEY_PREVIOUS, not CREDENTIALS_ENCRYPTION_KEY: no api or worker has started with the new key yet, or the new key is mistyped here',
  other:
    'the platform remembers a key that is neither CREDENTIALS_ENCRYPTION_KEY nor CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: this is not the environment of the deployed worker',
  none: 'Redis holds no memory of the key under this prefix: check REDIS_URL and QUEUE_PREFIX (the ones of the deployed worker)',
  unreachable:
    'Redis could not be read (REDIS_URL), so CREDENTIALS_ENCRYPTION_KEY cannot be checked'
}

// One kind of values of one organization, until its cap stops cutting it. A capped pass that sealed and masked nothing would give the same
// answer for ever (the rows that never open fill the cap), so it ends there and the run does not answer success.
async function drain(
  label: string,
  organizationId: string,
  pass: () => Promise<SweepPass>,
  write: SweepPorts['write']
): Promise<SweepExit> {
  for (;;) {
    const report = await pass()
    const { scanned, current, resealed, masked, maskFailed, conflicts, failed, truncated } = report
    write(
      `${organizationId} ${label} scanned=${scanned} current=${current} resealed=${resealed} masked=${masked} conflicts=${conflicts} failed=${JSON.stringify(failed)} maskFailed=${JSON.stringify(maskFailed)} truncated=${String(truncated)}${report.pendingBinding === undefined ? '' : ` pendingBinding=${JSON.stringify(report.pendingBinding)}`}`
    )
    if (truncated && resealed + masked > 0) continue
    // A conflict is a row somebody changed meanwhile: it was left as it was, and a rotation is not over until another run takes it
    const failures = Object.keys(failed).length + Object.keys(maskFailed).length
    return truncated || conflicts > 0 || failures > 0 ? 1 : 0
  }
}

export async function runSealedSweep(args: SweepArgs, ports: SweepPorts): Promise<SweepExit> {
  const given = args.organizations
  if (given !== 'all') {
    for (const id of given) {
      if (!(await ports.organizationExists(id))) {
        ports.write(`refused: no organization ${id}`)
        return 2
      }
    }
    ports.write('the counts below are of the whole database, not only of the organizations given')
  }
  // A dry run only counts: no service is called, so nothing can be written
  if (!args.apply) return ports.verdict()
  if (!ports.switchOn) {
    ports.write(
      'refused: SEALED_BINDING_ENABLED is not true in the environment of this command. Set it only when no replica of the api or the worker from before the binding is left'
    )
    return 2
  }
  if (args.rotate && !ports.previousKey) {
    ports.write('refused: --rotate needs CREDENTIALS_ENCRYPTION_KEY_PREVIOUS')
    return 2
  }
  // With a previous key held a run seals again with the current one: a mistyped current key would lose the data. Without one, only what the
  // current key opens is written, so there is nothing to ask
  if (ports.previousKey) {
    const state = await ports.deployedKey()
    if (state !== RememberedKeyStates.CURRENT) {
      ports.write(`refused: ${KEY_REFUSALS[state]}. Nothing was written`)
      return 2
    }
  }
  if (!(await ports.sameDatabase())) {
    ports.write('refused: what is left could not be counted afterwards. Nothing was written')
    return 2
  }
  let exit: SweepExit = 0
  let swept = 0
  // Only the read of a page can throw here: each organization has its own catch. Values may be sealed by now, so what follows is still said
  try {
    for await (const page of given === 'all' ? ports.organizationPages() : [given]) {
      for (const organizationId of page) {
        try {
          const credentials = await drain(
            'credentials',
            organizationId,
            () => ports.credentials(organizationId, args.rotate),
            ports.write
          )
          const fiscal = await drain(
            'fiscal',
            organizationId,
            () => ports.fiscal(organizationId),
            ports.write
          )
          exit = worst(exit, worst(credentials, fiscal))
          swept += 1
        } catch (error) {
          ports.write(`${organizationId} not swept: ${describeFailure(error)}`)
          exit = 2
        }
      }
    }
  } catch (error) {
    ports.write(`the organizations could not be listed: ${describeFailure(error)}`)
    exit = 2
  }
  // The count of what is left sees the format, not the key: after a rotation, an organization nobody visited would still be under the previous one
  if (given === 'all') {
    try {
      const expected = await ports.organizationCount()
      if (swept < expected) {
        ports.write(`${swept} of ${expected} organizations were swept: run again`)
        exit = worst(exit, 1)
      }
    } catch (error) {
      // Values may be sealed by now: what follows must still be said
      ports.write(`the organizations could not be counted: ${describeFailure(error)}`)
      exit = 2
    }
  }
  const lost = ports.auditLost()
  if (lost > 0) {
    ports.write(
      `${lost} audit entries could not be written: the values were sealed with no record of it`
    )
    exit = worst(exit, 1)
  }
  return worst(exit, await ports.verdict())
}
