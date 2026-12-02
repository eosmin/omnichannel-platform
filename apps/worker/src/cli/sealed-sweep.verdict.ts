import pg from 'pg'

import {
  describeTarget,
  requireEveryRow,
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

const CONNECT_TIMEOUT_MS = 10_000

function openOwner(url: string): VerdictClient {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS
  })
  // A connection dropped while idle is an event: unheard, it would end the process with a stack and exit 1. The next query fails instead
  client.on('error', () => undefined)
  return client
}

// Runs `work` over a connection of the owner, only if it is on the database that is swept: a zero of another one would read as done
async function onTheSweptDatabase<T>(
  input: VerdictInput,
  work: (client: VerdictClient) => Promise<T>,
  refused: T
): Promise<T> {
  const { ownerUrl, write } = input
  if (ownerUrl === undefined || !URL.canParse(ownerUrl)) {
    write(
      'could not count what is left: DIRECT_DATABASE_URL (the owner of the database) is required'
    )
    return refused
  }
  let client: VerdictClient | undefined
  try {
    write(`counted in: ${describeTarget(ownerUrl)}`)
    client = (input.open ?? openOwner)(ownerUrl)
    await client.connect()
    const swept = await input.identityOfTheSweep()
    const [counted] = (await client.query(DATABASE_IDENTITY_SQL)).rows
    if (
      swept === undefined ||
      counted?.['database'] !== swept.database ||
      counted['started'] !== swept.started
    ) {
      write(
        'could not count what is left: DIRECT_DATABASE_URL is not the database of DATABASE_URL, the one that is swept'
      )
      return refused
    }
    return await work(client)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    write(
      `could not count what is left: ${message.startsWith(HIDDEN_ROWS_PREFIX) ? message : describeFailure(error)}`
    )
    return refused
  } finally {
    await client?.end().catch(() => undefined)
  }
}

// Asked before the first write: the same database, and a role that will be able to count it
export function sealedSweepPreflight(input: VerdictInput): Promise<boolean> {
  return onTheSweptDatabase(
    input,
    async client => {
      await requireEveryRow(client)
      return true
    },
    false
  )
}

// What is left, by the count of `pnpm sealed:count-format1` (it refuses a role that row level security may hide a row from)
export function sealedSweepVerdict(input: VerdictInput): Promise<SweepExit> {
  return onTheSweptDatabase<SweepExit>(input, client => runFormat1Count(client, input.write), 2)
}
