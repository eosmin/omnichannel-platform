/* eslint-disable no-restricted-syntax -- a helper of the suites: it sets PGOPTIONS in the environment of the test process before the app is built, the way env.ts sets the rest */
// Runs the sessions of the database that a suite opens from now on in a zone that is not UTC, so a statement that reads a column without zone with the
// wall clock of the session (`now()`) fails on every machine and in the CI, whatever zone the server has. node-postgres reads PGOPTIONS each time it
// opens a connection and the option of the startup wins over the setting of the role. Call it before the app is created and give back what it
// returns in afterAll: the connections the pool opens later in the run keep the zone until then.
export const SESSION_ZONE_NOT_UTC = 'America/El_Salvador'

export function pinSessionZone(zone: string = SESSION_ZONE_NOT_UTC): () => void {
  const before = process.env['PGOPTIONS']
  process.env['PGOPTIONS'] = `-c TimeZone=${zone}`
  return () => {
    if (before === undefined) delete process.env['PGOPTIONS']
    else process.env['PGOPTIONS'] = before
  }
}
