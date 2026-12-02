// Fails when a file of the repository (tracked or about to be) refers to the private notes of the owner
// or to a home directory. The repository is public. Usage: tsx scripts/validate-public-text.ts
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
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

// A link is committed as the path it points to. A submodule has no text of its own, and a file deleted
// but not staged cannot be read. A binary file is read too: one NUL byte must not hide the rest
const files = [...new Set(git(['--cached', '--others', '--exclude-standard']))].flatMap(file => {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink() === true) return [{ file, text: readlinkSync(file) }]
  return stat?.isFile() === true ? [{ file, text: readFileSync(file, 'utf8') }] : []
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
