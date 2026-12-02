// What CI would fail on, for the projects that the branch touches (pre-push hook). No Docker, no
// database. A push that only changes docs/ is not checked, except for the validators that read the plan
// and the checks of paths and text (stray files, public text).
// Usage: tsx scripts/validate-affected.ts [--since <sha>] [--full]
//   --full: also run the unit tests (`nx affected --targets=test`), which the hook leaves to CI (required
//   check `unit-tests`, with the coverage thresholds).
//   --since: the commit the remote branch is at, which the pre-push hook passes. What is pushed is
//   then the commits after it, so a documentation commit on top of code that was already checked
//   is not checked again.
import { execFileSync, spawnSync } from 'node:child_process'
import { argv, exit } from 'node:process'

import { type AffectedStep, isDocsOnly, parseArgs, selectSteps } from './lib/affected'

function git(...args: string[]): string {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const hint =
      args[0] === 'merge-base' ? '\nis this a shallow clone? try `git fetch --unshallow`' : ''
    console.error(`git ${args.join(' ')} failed: ${detail}${hint}`)
    exit(1)
  }
}

function exists(ref: string): boolean {
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', ref]).status === 0
}

function isAncestorOfHead(commit: string): boolean {
  return spawnSync('git', ['merge-base', '--is-ancestor', commit, 'HEAD']).status === 0
}

function changedSince(commit: string): string[] {
  return git('diff', '--name-only', '--no-renames', commit, 'HEAD').split('\n').filter(Boolean)
}

const args = parseArgs(argv.slice(2))
if (args.unknown.length > 0) {
  console.error(
    `unknown or incomplete argument(s): ${args.unknown.join(' ')} (known: --since <sha> --full)`
  )
  exit(1)
}

const baseRef = ['origin/main', 'main'].find(exists)
if (baseRef === undefined) {
  console.error('neither origin/main nor main exists here: run `git fetch origin main` first')
  exit(1)
}
const base = git('merge-base', baseRef, 'HEAD')
const changed = changedSince(base)

if (changed.length === 0) {
  console.log(`nothing changed since ${baseRef}: nothing to check`)
  exit(0)
}

// A remote commit that this clone does not have, or that is no longer behind HEAD (a branch that
// was rebased or rewritten), cannot tell what is pushed: then the whole branch is checked
const { since, full } = args
const pushed = since !== undefined && isAncestorOfHead(since) ? changedSince(since) : changed
if (pushed.length === 0) {
  console.log('nothing new is pushed: nothing to check')
  exit(0)
}
// The plan is read by three validators (the isolation exemptions, the frontend map and the plugin API map), so a push that
// only edits it runs those three: a step renamed or deferred must not first break in CI
const PLAN_FILE = 'docs/IMPLEMENTATION_PLAN.md'
const PLAN_CHECKS = ['validate:isolation', 'validate:frontend', 'validate:plugin-api']
// A stray backup (`docs/x.md-e`) is exactly what a docs-only push can carry: that check is path-based and always runs
const STRAY_CHECK = 'validate:stray-files'
// So is a private reference: it is text, and documentation is where it is written
const PUBLIC_TEXT_CHECK = 'validate:public-text'
const docsOnly = isDocsOnly(pushed)
const docsChecks = [
  ...(pushed.includes(PLAN_FILE) ? PLAN_CHECKS : []),
  STRAY_CHECK,
  PUBLIC_TEXT_CHECK
]

const STEPS: AffectedStep[] = [
  {
    name: 'lint and type-check (affected)',
    command: [
      'exec',
      'nx',
      'affected',
      '--targets=lint,type-check',
      `--base=${base}`,
      '--head=HEAD'
    ]
  },
  {
    name: 'test (affected)',
    tests: true,
    command: ['exec', 'nx', 'affected', '--targets=test', `--base=${base}`, '--head=HEAD']
  },
  { name: 'format:check', command: ['format:check'] },
  { name: 'validate:env', command: ['validate:env'] },
  { name: 'validate:deprecations', command: ['validate:deprecations'] },
  { name: 'validate:stray-files', command: ['validate:stray-files'] },
  { name: 'validate:public-text', command: ['validate:public-text'] },
  { name: 'validate:translations', command: ['validate:translations'] },
  { name: 'validate:rollbacks', command: ['validate:rollbacks'] },
  { name: 'validate:isolation', command: ['validate:isolation'] },
  { name: 'validate:rls', command: ['validate:rls'] },
  { name: 'validate:definer', command: ['validate:definer'] },
  { name: 'validate:frontend', command: ['validate:frontend'] },
  { name: 'validate:channel-agnostic', command: ['validate:channel-agnostic'] },
  { name: 'validate:sealed-aad', command: ['validate:sealed-aad'] },
  { name: 'validate:rls-worker', command: ['validate:rls-worker'] },
  { name: 'validate:external-io', command: ['validate:external-io'] },
  { name: 'validate:carrier-agnostic', command: ['validate:carrier-agnostic'] },
  { name: 'validate:fiscal-agnostic', command: ['validate:fiscal-agnostic'] },
  { name: 'validate:plugin-api', command: ['validate:plugin-api'] },
  { name: 'validate:store-context-writes', command: ['validate:store-context-writes'] },
  { name: 'validate:refused-audit', command: ['validate:refused-audit'] },
  { name: 'validate:enqueue-after-commit', command: ['validate:enqueue-after-commit'] },
  { name: 'validate:replica', command: ['validate:replica'] },
  { name: 'validate:image-hosts', command: ['validate:image-hosts'] },
  { name: 'validate:ci-shards', command: ['validate:ci-shards'] },
  // Pure code, a second to run: a contract that breaks is seen before the push and not in CI
  { name: 'test:contracts', command: ['test:contracts'] }
]

const toRun = selectSteps(STEPS, { full })
for (const { name, command } of docsOnly
  ? toRun.filter(({ name }) => docsChecks.includes(name))
  : toRun) {
  console.log(`\n> ${name}`)
  const result = spawnSync('pnpm', command, { stdio: 'inherit' })
  if (result.error !== undefined) console.error(`could not run pnpm: ${result.error.message}`)
  if (result.status !== 0) {
    console.error(`\n${name} failed: fix it before pushing (CI would fail on it too)`)
    exit(result.status ?? 1)
  }
}
console.log(
  full
    ? '\nall checks passed'
    : '\nall checks passed (the tests run in CI: `pnpm validate:affected --full` runs them here)'
)
