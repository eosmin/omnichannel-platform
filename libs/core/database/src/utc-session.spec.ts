import { sessionZoneProblem } from './utc-session'

describe('the zone of the session at the start', () => {
  it.each(['UTC', 'Etc/UTC', 'GMT', 'Zulu'])(
    'accepts %s: what counts is that the session reads timestamps as UTC does',
    zone => {
      expect(
        sessionZoneProblem('DATABASE_URL', { roleName: 'platform_app', zone, utc: true })
      ).toBeNull()
    }
  )

  it.each(['America/El_Salvador', 'Asia/Tokyo', 'Europe/London', 'localtime'])(
    'refuses %s and names the connection, the role, the zone and the fix',
    zone => {
      const problem = sessionZoneProblem('DATABASE_URL', {
        roleName: 'platform_worker',
        zone,
        utc: false
      })
      expect(problem).toContain('DATABASE_URL')
      expect(problem).toContain('platform_worker')
      expect(problem).toContain(zone)
      expect(problem).toContain(
        "ALTER ROLE platform_worker IN DATABASE <database> SET timezone = 'UTC'"
      )
    }
  )

  it('refuses a session whose zone could not be read', () => {
    expect(sessionZoneProblem('DATABASE_URL', undefined)).toContain('could not be read')
  })
})
