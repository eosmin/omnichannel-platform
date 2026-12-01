import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Every column of time is `timestamp without time zone` and Prisma writes it in UTC, so a `now()` that is compared with such a column, or written in
// it, must be asked in UTC: a bare `now()` is read in the zone of the session (a token that died an hour ago in El Salvador lived five hours more).
// The files that turned the clock of the public data request flow into UTC keep every `now()` inside `(now() AT TIME ZONE 'UTC')`.
const ROOT = join(__dirname, '../../../../..')
// The migration, and every file of code of the data request flow (api and worker): a bare now() added to any of them fails here
const SCANNED = ['apps/api/src/modules/compliance', 'apps/worker/src/compliance']
const code = (dir: string): string[] =>
  readdirSync(join(ROOT, dir))
    .filter(name => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
    .map(name => `${dir}/${name}`)
const FILES = [
  ...SCANNED.flatMap(code),
  'libs/core/database/prisma/migrations/20270328130000_session_utc_dsr_lookups/migration.sql'
]

describe('the clock of the public data request flow is asked in UTC', () => {
  it.each(FILES)('%s has no bare now()', file => {
    const lines = readFileSync(join(ROOT, file), 'utf8').split('\n')
    const bare = lines
      .map((text, index) => ({ text, line: index + 1 }))
      // The comments say now() in words
      .filter(({ text }) => !/^\s*(--|\/\/|\*)/.test(text))
      .filter(({ text }) =>
        /(?<!Date\.)\bnow\(\)/i.test(text.replace(/\(now\(\) AT TIME ZONE 'UTC'\)/gi, ''))
      )
    expect(bare).toEqual([])
  })

  it('finds the clock it is looking for (a rename of a file cannot make the guard pass by reading nothing)', () => {
    expect(FILES.length).toBeGreaterThan(20)
    for (const file of [
      FILES[FILES.length - 1],
      'apps/api/src/modules/compliance/dsr-export-download.service.ts'
    ]) {
      expect(readFileSync(join(ROOT, file as string), 'utf8')).toContain(
        "(now() AT TIME ZONE 'UTC')"
      )
    }
  })
})
