import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process, { argv, stderr, stdout } from 'node:process'

import type { FiscalRepresentation } from '@platform/fiscal/sdk'

import { renderRepresentationPdf } from './fiscal-representation-pdf'

// A tool of development: draws the model of a representation kept in a JSON file (`pnpm fiscal:sample-ticket` writes a sample one)
//
//   tsx run-render-representation.ts model.json output.pdf
async function main(): Promise<void> {
  const [input, output] = argv.slice(2)
  if (input === undefined || output === undefined) {
    throw new Error('usage: run-render-representation <model.json> <output.pdf>')
  }
  const model = JSON.parse(readFileSync(resolve(input), 'utf8')) as FiscalRepresentation
  writeFileSync(resolve(output), await renderRepresentationPdf(model, new Date()))
  stdout.write(`${resolve(output)}\n`)
}

main().catch((error: unknown) => {
  stderr.write(`${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exitCode = 1
})
