// Fails when a supported locale lacks a key of the source locale, or the source lacks a key that
// the constants imply (enum values, error codes, notification types).
// It also fails on a conflict of the api the web has no phrase for. Usage: tsx scripts/validate-translations.ts [--require-main]
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { argv, exit } from 'node:process'

import * as domain from '@platform/core/domain'
import { generatedI18nKeys, SOURCE_LOCALE, SUPPORTED_LOCALES } from '@platform/core/i18n'

import {
  CONFLICT_PHRASE_GROUPS,
  DYNAMIC_KIND_SENDERS,
  NOT_FOR_THE_WEB
} from './conflict-phrase-debt'
import {
  type ConflictDebt,
  findConflictPhraseProblems,
  findDebtGrowth,
  type SourceFile
} from './lib/conflict-phrases'
import { findMissingTranslations, flattenKeys, type LocaleKeys } from './lib/translations'

const MESSAGES_DIR = 'apps/web/messages'
// The messages of one route, which only that route loads (`<name>.<locale>.json`): their keys are full paths, so they count as
// keys of the locale like the rest
const ROUTES_DIR = `${MESSAGES_DIR}/routes`

function readObject(file: string): Record<string, unknown> {
  let messages: unknown
  try {
    messages = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    console.error(
      `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    )
    exit(1)
  }
  if (typeof messages !== 'object' || messages === null || Array.isArray(messages)) {
    console.error(`${file} must hold an object of messages`)
    exit(1)
  }
  return messages as Record<string, unknown>
}

function load(locale: string): LocaleKeys {
  const file = `${MESSAGES_DIR}/${locale}.json`
  if (!existsSync(file)) {
    console.error(`${file} is missing: every supported locale needs its message file`)
    exit(1)
  }
  const keys = new Set(flattenKeys(readObject(file)))
  const routeFiles = existsSync(ROUTES_DIR)
    ? readdirSync(ROUTES_DIR).filter(name => name.endsWith(`.${locale}.json`))
    : []
  for (const name of routeFiles) {
    for (const key of flattenKeys(readObject(`${ROUTES_DIR}/${name}`))) keys.add(key)
  }
  return { locale, keys }
}

// The message files arrive with the web app (Step 3.1): until then there is nothing to compare
if (!existsSync(MESSAGES_DIR)) {
  console.log(`${MESSAGES_DIR} does not exist yet: no translations to validate`)
  exit(0)
}

// Every object of kinds of conflict of the domain, by its name
function conflictKinds(): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(domain as Record<string, unknown>)
      .filter(([name]) => name.endsWith('Conflicts') && !NOT_FOR_THE_WEB.includes(name))
      .map(([name, values]) => [name, Object.values(values as Record<string, string>)])
  )
}

// What can answer a request of the web: the api and the libraries, without their specs and without the factory that
// builds the answer
const FACTORY = 'libs/core/domain/errors/error-factories.ts'
function apiSources(): SourceFile[] {
  return execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/api/src', 'libs'],
    { encoding: 'utf8' }
  )
    .split('\0')
    .filter(
      file =>
        file.endsWith('.ts') && !file.endsWith('.spec.ts') && file !== FACTORY && existsSync(file)
    )
    .map(file => ({ file, text: readFileSync(file, 'utf8') }))
}

const DEBT_FILE = 'scripts/conflict-phrase-debt.json'

// The lists cannot be raised to make the check pass: they are compared with the ones of main. With --require-main
// (CI) a missing ref fails, because skipping the comparison would let a pull request raise its own limit
function debtOfMain(): ConflictDebt | undefined {
  const ref = ['origin/main', 'main'].find(
    candidate => spawnSync('git', ['rev-parse', '--verify', '--quiet', candidate]).status === 0
  )
  const base =
    ref === undefined
      ? undefined
      : spawnSync('git', ['merge-base', ref, 'HEAD'], { encoding: 'utf8' })
  if (base === undefined || base.status !== 0) {
    if (argv.includes('--require-main')) {
      console.error('cannot find main to compare the conflict debt with (fetch-depth 0?)')
      exit(1)
    }
    return undefined
  }
  const shown = spawnSync('git', ['show', `${base.stdout.trim()}:${DEBT_FILE}`], {
    encoding: 'utf8'
  })
  // The commit that creates the lists has nothing to compare with
  return shown.status === 0 ? (JSON.parse(shown.stdout) as ConflictDebt) : undefined
}

const debt = JSON.parse(readFileSync(DEBT_FILE, 'utf8')) as ConflictDebt
const previousDebt = debtOfMain()
const grown = previousDebt === undefined ? [] : findDebtGrowth(previousDebt, debt)

const locales = SUPPORTED_LOCALES.map(load)
const source = locales.find(({ locale }) => locale === SOURCE_LOCALE) ?? load(SOURCE_LOCALE)

const problems = findMissingTranslations(
  source,
  locales.filter(({ locale }) => locale !== SOURCE_LOCALE),
  generatedI18nKeys()
)

const conflictProblems = findConflictPhraseProblems({
  kinds: conflictKinds(),
  groups: CONFLICT_PHRASE_GROUPS,
  messages: Object.fromEntries(locales.map(({ locale, keys }) => [locale, keys])),
  kindDebt: debt.kinds,
  sources: apiSources(),
  bareDebt: debt.bare,
  dynamicSenders: DYNAMIC_KIND_SENDERS
})

for (const { locale, missing } of problems) {
  console.error(`[${locale}] missing ${missing.length} keys:\n  ${missing.join('\n  ')}`)
}
if (conflictProblems.length > 0) {
  console.error(`conflicts without a phrase:\n  ${conflictProblems.join('\n  ')}`)
}
if (grown.length > 0) {
  console.error(`${DEBT_FILE} owes more than on main; it can only shrink:\n  ${grown.join('\n  ')}`)
}
if (problems.length > 0 || conflictProblems.length > 0 || grown.length > 0) exit(1)
console.log(`translations complete for ${SUPPORTED_LOCALES.join(', ')}`)
