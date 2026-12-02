import 'dotenv-flow/config'
import { exit } from 'node:process'

import pg from 'pg'

import { describeTarget, runFormat1Count } from '@platform/core/database/sealed-format1-count'

import { loadOwnerDatabaseUrl } from './db-role-env'

// Counts, per column, the sealed values that are not format 2, before `prisma migrate deploy` of `20270328100000_sealed_refuse_format_1`. Prints
// `table.column=count` for the 16 columns, never a value. Exit 0: every count is zero, the migration can run. Exit 1: a count is above zero, do not
// run it. Exit 2: it could not read (no URL, no connection, or a role from which row level security may hide rows). Reads only (a READ ONLY transaction), over DIRECT_DATABASE_URL, the owner's.
//
//   pnpm sealed:count-format1
const url = loadOwnerDatabaseUrl()
if (url === undefined) {
  console.error('DIRECT_DATABASE_URL (the owner of the database) is required and must be a URL')
  exit(2)
}

const client = new pg.Client({ connectionString: url })
let code: 0 | 1 | 2 = 2
try {
  // Which database it is: a `.env` file may give another URL than the one the operator has in mind. Host and name only, never the credentials
  console.log(`database: ${describeTarget(url)}`)
  await client.connect()
  code = await runFormat1Count(client, line => console.log(line))
} catch (error) {
  console.error(`could not count: ${error instanceof Error ? error.message : 'unknown error'}`)
} finally {
  await client.end().catch(() => undefined)
}
exit(code)
