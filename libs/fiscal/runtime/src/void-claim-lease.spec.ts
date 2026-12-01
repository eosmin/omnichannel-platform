import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// `fiscal_documents.void_claim_until` is a `timestamp without time zone` that Prisma reads and writes in UTC. The lease of an invalidation is written and
// compared in ONE way, in SQL and in UTC (`heldVoidClaims`, and the UPDATE of `claimVoid`): a bare `now()` is the wall clock of the session, and the clock of
// the process cannot be compared with a value written by SQL. A suite with sessions in another zone proves the behavior (fiscal-documents.spec,
// fiscal-remission-notes.spec); this keeps the shape from coming back where that suite does not look.
const SOURCE = readFileSync(join(__dirname, 'fiscal-documents.service.ts'), 'utf8').split('\n')

describe('the lease of an invalidation is written and compared in UTC, in one place', () => {
  const sql = SOURCE.map((text, index) => ({ text, line: index + 1 })).filter(({ text }) =>
    /void_claim_until\s*(>|<|=|\+)(?!\s*NULL)/i.test(text)
  )

  it('finds the statements it guards (a rename cannot make it pass by reading nothing)', () => {
    expect(sql.length).toBeGreaterThanOrEqual(2)
  })

  it.each(sql.map(({ text, line }) => [line, text.trim()] as const))(
    'line %s asks the clock in UTC: %s',
    (_line, text) => {
      expect(text).toContain("(now() AT TIME ZONE 'UTC')")
    }
  )

  it('never compares the lease read by Prisma with the clock of the process', () => {
    const source = SOURCE.join('\n')
    expect(source).not.toMatch(/voidClaimUntil\s*(!==|===)?[^\n]*getTime\(\)/)
    expect(source).not.toMatch(/voidClaimUntil:\s*true/)
  })
})
