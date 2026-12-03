import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { argv, stdout } from 'node:process'

import { sampleRepresentation } from './sample-ticket'

// First step of `pnpm fiscal:sample-ticket`: writes the model of the sample, which the renderer of the runtime then draws
const SAMPLE_ITEMS = 3

const output = resolve(argv[2] ?? 'dist/sample-ticket.json')
mkdirSync(dirname(output), { recursive: true })
const representation = sampleRepresentation(SAMPLE_ITEMS, new Date())
writeFileSync(output, JSON.stringify(representation))
stdout.write(`${representation.qrUrl ?? ''}\n`)
