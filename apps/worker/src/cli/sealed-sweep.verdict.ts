import pg from 'pg'

import {
  describeTarget,
  runFormat1Count,
  type Queryable
} from '@platform/core/database/sealed-format1-count'

import { describeFailure } from './sealed-sweep.failure'
import type { SweepExit } from './sealed-sweep.runner'

// Which database a connection is on: the oid of the database and the start of its server, the same through a pooler and straight to Postgres
export const DATABASE_IDENTITY_SQL = `SELECT (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())::text AS "database",
  EXTRACT(EPOCH FROM pg_catalog.pg_postmaster_start_time())::text AS "started"`

export interface DatabaseIdentity {
  database: string
  started: string
}

export type VerdictClient = Queryable & { connect(): Promise<unknown>; end(): Promise<unknown> }

// The refusal of the count when row level security may hide a row: it names tables and nothing else, so it is printed whole
const HIDDEN_ROWS_PREFIX = 'the role of DIRECT_DATABASE_URL does not see every row of '

export interface VerdictInput {
  // DIRECT_DATABASE_URL: the owner of the database, as for `pnpm sealed:count-format1`
  ownerUrl: string | undefined
  identityOfTheSweep: () => Promise<DatabaseIdentity | undefined>
  write: (line: string) => void
  open?: (url: string) => VerdictClient
}

// What is left, by the count of `pnpm sealed:count-format1` (it refuses a role that row level security may hide a row from), and only of the
// database that was swept: a zero of another one would read as done
export async function sealedSweepVerdict(input: VerdictInput): Promise<SweepExit> {
  const { ownerUrl, write } = input
  if (ownerUrl === undefined || !URL.canParse(ownerUrl)) {
    write(
      'could not count what is left: DIRECT_DATABASE_URL (the owner of the database) is required'
    )
    return 2
  }
  const open = input.open ?? ((url: string) => new pg.Client({ connectionString: url }))
  let client: VerdictClient | undefined
  try {
    write(`counted in: ${describeTarget(ownerUrl)}`)
    client = open(ownerUrl)
    await client.connect()
    const swept = await input.identityOfTheSweep()
    const [counted] = (await client.query(DATABASE_IDENTITY_SQL)).rows
    if (
      swept === undefined ||
      counted?.['database'] !== swept.database ||
      counted['started'] !== swept.started
    ) {
      write(
        'could not count what is left: DIRECT_DATABASE_URL is not the database of DATABASE_URL, the one that was swept'
      )
      return 2
    }
    return await runFormat1Count(client, write)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    write(
      `could not count what is left: ${message.startsWith(HIDDEN_ROWS_PREFIX) ? message : describeFailure(error)}`
    )
    return 2
  } finally {
    await client?.end().catch(() => undefined)
  }
}
