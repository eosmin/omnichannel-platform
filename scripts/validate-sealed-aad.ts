// Fails when a call seals a value without its associated data, or opens one without it, in a place that did not before (Step 7.3-S18). What exists
// is frozen in two baselines (scripts/sealed-aad-baseline.json for the seals, scripts/sealed-aad-readers-baseline.json for the readers), which can
// only shrink: as a call is bound, run with --update-down to lower its entry.
// The third baseline (scripts/sealed-aad-refuse-baseline.json) is the readers that accept format 1 (PR 4).
// Usage: tsx scripts/validate-sealed-aad.ts [--update-down | --require-main]
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { argv, exit } from 'node:process'

import {
  type Baseline,
  baselineGrowth,
  checkAgainstBaseline,
  type Counts,
  lowerBaseline,
  slackOf
} from './lib/channel-agnostic'
import {
  countOpensWithoutData,
  countOpensWithoutRefuse,
  countSealsWithoutData,
  isScanned
} from './lib/sealed-aad'

interface Check {
  name: string
  baselineFile: string
  count: (source: string) => Counts
  // What a failure says, and what to do about it
  what: string
  fix: string
}

const CHECKS: readonly Check[] = [
  {
    name: 'seals',
    baselineFile: 'scripts/sealed-aad-baseline.json',
    count: countSealsWithoutData,
    what: 'seals without associated data',
    fix: 'Pass the data: sealedAad(purpose, scope id, row id)'
  },
  {
    name: 'readers',
    baselineFile: 'scripts/sealed-aad-readers-baseline.json',
    count: countOpensWithoutData,
    what: 'opens without associated data',
    fix: 'Open with the data of the row, the same sealedAad the writer used'
  },
  {
    name: 'refusals',
    baselineFile: 'scripts/sealed-aad-refuse-baseline.json',
    count: countOpensWithoutRefuse,
    what: 'opens that do not refuse format 1',
    fix: 'Pass REFUSE_FORMAT_1 as the options of the open (a column that is bound never holds a value without its data)'
  }
]

const listed = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
)
const files = [...new Set(listed.split('\0'))].filter(
  file => isScanned(file) && statSync(file, { throwIfNoEntry: false })?.isFile() === true
)
const sources = new Map(files.map(file => [file, readFileSync(file, 'utf8')]))

function currentOf(check: Check): Record<string, Counts> {
  const current: Record<string, Counts> = {}
  for (const [file, source] of sources) {
    const counts = check.count(source)
    if (counts.code > 0) current[file] = counts
  }
  return current
}

const currents = new Map(CHECKS.map(check => [check, currentOf(check)]))
const baselines = new Map(
  CHECKS.map(check => [check, JSON.parse(readFileSync(check.baselineFile, 'utf8')) as Baseline])
)

if (argv.includes('--update-down')) {
  // Both baselines are lowered in memory and written only when every check can be: a failed run leaves the tree as it was
  const lowered = new Map<Check, Baseline>()
  let failed = false
  for (const check of CHECKS) {
    try {
      lowered.set(check, lowerBaseline(baselines.get(check) as Baseline, currents.get(check) ?? {}))
    } catch (error) {
      failed = true
      console.error(error instanceof Error ? error.message : String(error))
      console.error(`fix the code instead (${check.name}): ${check.fix}`)
    }
  }
  if (!failed) {
    for (const [check, next] of lowered) {
      writeFileSync(check.baselineFile, `${JSON.stringify(next, null, 2)}\n`)
      console.log(
        `baseline of the ${check.name} lowered: ${Object.keys(next).length} files still have ${check.what}`
      )
    }
  }
  exit(failed ? 1 : 0)
}

if (files.length === 0) {
  console.error('sealed-aad: no file to scan; run it from the root of the repository')
  exit(1)
}

// A baseline file itself cannot be raised to make a check pass: it is compared with the one of main. With --require-main (CI) a missing ref
// fails the check, because skipping the comparison would let a pull request raise its own limit
function baselineOfMain(file: string): Baseline | undefined {
  const ref = ['origin/main', 'main'].find(
    candidate => spawnSync('git', ['rev-parse', '--verify', '--quiet', candidate]).status === 0
  )
  const base =
    ref === undefined
      ? undefined
      : spawnSync('git', ['merge-base', ref, 'HEAD'], { encoding: 'utf8' })
  if (base === undefined || base.status !== 0) {
    if (argv.includes('--require-main')) {
      console.error('sealed-aad: cannot find main to compare the baseline with (fetch-depth 0?)')
      exit(1)
    }
    return undefined
  }
  const shown = spawnSync('git', ['show', `${base.stdout.trim()}:${file}`], {
    encoding: 'utf8'
  })
  // The commit that creates a baseline has nothing to compare with
  return shown.status === 0 ? (JSON.parse(shown.stdout) as Baseline) : undefined
}

const failures: string[] = []
for (const check of CHECKS) {
  const baseline = baselines.get(check) as Baseline
  const previous = baselineOfMain(check.baselineFile)
  if (previous !== undefined) {
    for (const file of baselineGrowth(previous, baseline)) {
      failures.push(
        `${check.baselineFile}: the entry of ${file} is higher than on main; it can only shrink`
      )
    }
  }
  for (const { file, kind, allowed, found } of checkAgainstBaseline(
    baseline,
    currents.get(check) ?? {}
  )) {
    failures.push(
      `${file}: ${found.code} ${check.what} (${kind === 'new' ? 'new in this file' : `${allowed.code} allowed`}). ${check.fix}`
    )
  }
}

if (failures.length > 0) {
  console.error('Seals and opens without associated data (Step 7.3-S18):')
  for (const failure of failures) console.error(`  ${failure}`)
  exit(1)
}
for (const check of CHECKS) {
  const slack = slackOf(baselines.get(check) as Baseline, currents.get(check) ?? {})
  if (slack.length > 0) {
    console.warn(
      `sealed-aad: the baseline of the ${check.name} can go down for ${slack.length} files (not a failure): pnpm validate:sealed-aad --update-down`
    )
  }
  console.log(
    `sealed-aad: ${files.length} files scanned, ${Object.keys(currents.get(check) ?? {}).length} still have ${check.what} (${check.name})`
  )
}
