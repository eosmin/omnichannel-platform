// Fails when a file of the repository (tracked or about to be) refers to the private notes of the owner
// or to a home directory. The repository is public. Usage: tsx scripts/validate-public-text.ts
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { exit } from 'node:process'

import { checkPublicText } from './lib/public-text'
import { PUBLIC_TEXT_EXCEPTIONS } from './public-text-exceptions'

// NUL-separated, so that accents are not quoted
const git = (args: string[]): string[] =>
  execFileSync('git', ['ls-files', '-z', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  })
    .split('\0')
    .filter(file => file !== '')

// A link or a submodule has no text of its own, and a file deleted but not staged cannot be read
const files = [...new Set(git(['--cached', '--others', '--exclude-standard']))]
  .filter(file => lstatSync(file, { throwIfNoEntry: false })?.isFile() === true)
  .map(file => {
    const content = readFileSync(file)
    // A binary file is checked by its name only
    return { file, text: content.includes(0) ? '' : content.toString('utf8') }
  })

const { findings, staleExceptions } = checkPublicText(files, PUBLIC_TEXT_EXCEPTIONS)
if (findings.length > 0) {
  console.error(
    'This repository is public. Remove these private references (say what the note holds instead):'
  )
  for (const { file, line, match, name } of findings)
    console.error(`  ${file}:${line}  ${name}: ${match}`)
}
for (const { file, match } of staleExceptions)
  console.error(`stale exception in scripts/public-text-exceptions.ts: ${file} (${match})`)
if (findings.length > 0 || staleExceptions.length > 0) exit(1)
console.log(`no private reference in ${files.length} files`)
