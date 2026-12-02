// The web precompiles its messages at build time (apps/web/next.config.ts). This formats every
// message of every file both ways, with the same libraries next-intl uses, and fails on any
// difference. Part of `pnpm validate:translations`.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { exit } from 'node:process'
import { pathToFileURL } from 'node:url'

import { findPrecompileDifferences, findRawCalls, type Format } from './lib/precompiled-messages'

const MESSAGES_DIR = 'apps/web/messages'
const TIME_ZONE = 'America/El_Salvador'
const SHOWN = 30

// Resolved from next-intl, so that the versions compared are the ones the build uses
const fromRoot = createRequire(`${process.cwd()}/package.json`)
const fromNextIntl = createRequire(fromRoot.resolve('next-intl'))

async function load<T>(name: string): Promise<T> {
  const loaded = (await import(pathToFileURL(fromNextIntl.resolve(name)).href)) as { default: T }
  return loaded.default
}

type FormatMessage = (
  key: string,
  message: unknown,
  values: unknown,
  options: Record<string, unknown>
) => unknown

function formatterOf(formatMessage: FormatMessage, locale: string): Format {
  const options = {
    locale,
    timeZone: TIME_ZONE,
    cache: { message: {} },
    formatters: {
      getNumberFormat: (...args: ConstructorParameters<typeof Intl.NumberFormat>) =>
        new Intl.NumberFormat(...args),
      getPluralRules: (...args: ConstructorParameters<typeof Intl.PluralRules>) =>
        new Intl.PluralRules(...args),
      getDateTimeFormat: (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) =>
        new Intl.DateTimeFormat(...args)
    }
  }
  return (message, values) => formatMessage('key', message, values, options)
}

function messageFiles(): { file: string; locale: string }[] {
  return (
    readdirSync(MESSAGES_DIR, { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.json'))
      // `en.json` or `routes/returns.en.json`: the locale is what comes before `.json`
      .map(name => ({
        file: `${MESSAGES_DIR}/${name}`,
        locale: /(\w+)\.json$/.exec(name)?.[1] ?? ''
      }))
  )
}

function webSources(): { file: string; text: string }[] {
  return execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/web'],
    { encoding: 'utf8' }
  )
    .split('\0')
    .filter(file => /\.tsx?$/.test(file) && !/\.spec\.tsx?$/.test(file) && existsSync(file))
    .map(file => ({ file, text: readFileSync(file, 'utf8') }))
}

async function main(): Promise<void> {
  const compile = await load<(message: string) => unknown>('icu-minify/compile')
  const text = await load<FormatMessage>('use-intl/format-message')
  const compiled = await load<FormatMessage>('use-intl/format-message/format-only')
  const raw = findRawCalls(webSources())
  let failed = raw.length > 0
  if (failed) console.error(`t.raw does not work with precompiled messages:\n${raw.join('\n')}`)
  for (const { file, locale } of messageFiles()) {
    const messages = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const { compared, differences } = findPrecompileDifferences(messages, {
      compile,
      fromText: formatterOf(text, locale),
      fromCompiled: formatterOf(compiled, locale)
    })
    console.log(`${file}: ${compared} formattings compared, ${differences.length} different`)
    if (compared === 0 || differences.length > 0) {
      failed = true
      console.error(differences.slice(0, SHOWN).join('\n'))
    }
  }
  if (failed) exit(1)
}

main().catch((error: unknown) => {
  console.error(error)
  exit(1)
})
