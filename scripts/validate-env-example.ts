import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { ZodType } from 'zod'

import { webEnvSchema } from '../apps/web/lib/env-schema'
import { webServerEnvSchema } from '../apps/web/lib/server-env-schema'
import { metaEnvShape } from '../libs/channels/meta/src/meta-env'
import { toyEnvShape } from '../libs/channels/toy/src/toy-env'
import { envSchema } from '../libs/core/platform/config/env-schema'

import { dbRoleEnvSchema, poolerEnvSchema } from './db-role-env'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

// Variables read by tooling, not by the api or the worker: DIRECT_DATABASE_URL by prisma.config.ts
// the two role passwords by scripts/set-db-role-passwords.ts and the password of the pgbouncer role by the
// pooler suites. They come from that script's own
// schema and are always required.
const TOOLING_KEYS: readonly string[] = [
  ...Object.keys(dbRoleEnvSchema.shape),
  ...Object.keys(poolerEnvSchema.shape)
]

interface Declared {
  key: string
  commented: boolean
}

function declared(path: string): Declared[] {
  const entries: Declared[] = []
  for (const line of readFileSync(`${ROOT}${path}`, 'utf8').split('\n')) {
    const match = /^(#?)\s?([A-Z][A-Z0-9_]*)=/.exec(line)
    if (match?.[2] !== undefined) entries.push({ key: match[2], commented: match[1] === '#' })
  }
  return entries
}

// A key may be commented out only when the schema accepts it missing (optional or defaulted).
function mayBeOmitted(shape: Record<string, ZodType>, key: string): boolean {
  return shape[key]?.safeParse(undefined).success ?? false
}

function compare(
  path: string,
  shape: Record<string, ZodType>,
  toolingKeys: readonly string[]
): string[] {
  const entries = declared(path)
  const expected = [...Object.keys(shape), ...toolingKeys]
  const problems: string[] = []

  for (const key of expected) {
    const entry = entries.find(candidate => candidate.key === key)
    if (entry === undefined) {
      problems.push(`${path}: ${key} is in the schema but not declared`)
    } else if (entry.commented && !mayBeOmitted(shape, key)) {
      problems.push(`${path}: ${key} is required but commented out`)
    }
  }
  const seen = new Set<string>()
  for (const { key } of entries) {
    if (!expected.includes(key)) problems.push(`${path}: ${key} is declared but not in the schema`)
    if (seen.has(key)) problems.push(`${path}: ${key} is declared twice`)
    seen.add(key)
  }
  return problems
}

// A variable has ONE owner: two blocks that declare it would disagree about its type and default
function mergedShape(...shapes: Record<string, ZodType>[]): Record<string, ZodType> {
  const merged: Record<string, ZodType> = {}
  for (const shape of shapes) {
    for (const [key, schema] of Object.entries(shape)) {
      if (key in merged) {
        console.error(`${key} is declared by two blocks of variables`)
        process.exit(1)
      }
      merged[key] = schema
    }
  }
  return merged
}

const problems = [
  ...compare('.env.example', mergedShape(envSchema.shape, metaEnvShape, toyEnvShape), TOOLING_KEYS),
  ...compare('apps/web/.env.example', mergedShape(webEnvSchema.shape, webServerEnvSchema.shape), [])
]

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('env examples match their schemas')
