// What the api and the worker check about the zone of their sessions when they start. Every column of time is `timestamp without time zone` and
// Prisma writes it in UTC, but SQL that compares such a column with `now()` (or writes `now()` in it) reads the wall clock of the SESSION: on a
// session in El Salvador a token that died an hour ago lived five hours more. The roles of the application open their sessions in UTC (a setting of
// the role, migration 20270328130000); this refuses to start when a session is not, instead of running with a clock that is silently shifted.
// Pure: the facts come from `SESSION_ZONE_FACTS_SQL`, the decision is here so a unit spec can read it without a database.

export interface SessionZoneFacts {
  roleName: string
  // `SHOW TimeZone` of the session the check ran in
  zone: string
  // The session reads a timestamp the way UTC does, in winter and in summer (`GMT`, `Zulu` and `Etc/UTC` do; `Europe/London` does not): what
  // matters is the offset and not the name the zone was given
  utc: boolean
}

export const SESSION_ZONE_FACTS_SQL = `
  SELECT current_user::text AS "roleName", current_setting('TimeZone') AS "zone",
    (('2026-01-01 00:00:00+00'::timestamptz)::timestamp = '2026-01-01 00:00:00'::timestamp
      AND ('2026-07-01 00:00:00+00'::timestamptz)::timestamp = '2026-07-01 00:00:00'::timestamp) AS "utc"`

// `null` when the session is in UTC; otherwise the message of the start that fails, which names the role, the zone it found and the fix
export function sessionZoneProblem(
  connection: string,
  facts: SessionZoneFacts | undefined
): string | null {
  if (facts === undefined) return `the zone of the session of ${connection} could not be read`
  if (facts.utc) return null
  return (
    `the session of ${connection} (role ${facts.roleName}) is in the zone ${facts.zone}, not UTC: the columns of time have no zone and are written in UTC, ` +
    `so every comparison with now() would be shifted. Fix it with ALTER ROLE ${facts.roleName} IN DATABASE <database> SET timezone = 'UTC' ` +
    `(migration 20270328130000 does it for platform_app and platform_worker: run the migrations before this version), or remove the TimeZone ` +
    `option of the connection (a "options=-c TimeZone=..." parameter of the URL, a PGTZ or PGOPTIONS variable) or of PgBouncer.`
  )
}

// The columns of time have no zone and are written in UTC, and the database service refuses to start on a session in another one. The roles get
// UTC from a migration (20270328130000) that the database a command is run against may not have yet: a command sets it on its own sessions.
// Through a pooler that refuses the `options` startup parameter the command does not start: give it the URL of Postgres itself.
export function utcSessionUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl)
  const given = url.searchParams.get('options')
  url.searchParams.set('options', [given, '-c TimeZone=UTC'].filter(Boolean).join(' '))
  return url.toString()
}
