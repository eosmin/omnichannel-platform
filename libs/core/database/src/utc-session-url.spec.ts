import { utcSessionUrl } from './utc-session'

describe('The connection of a command of the platform', () => {
  const options = (url: string): string | null =>
    new URL(utcSessionUrl(url)).searchParams.get('options')

  it('opens its sessions in UTC, on a database whose roles do not do it yet', () => {
    expect(options('postgresql://u:p%40ss@h:5432/d')).toBe('-c TimeZone=UTC')
    expect(utcSessionUrl('postgresql://u:p%40ss@h:5432/d')).toContain('u:p%40ss@h:5432/d')
  })

  it('keeps the other parameters, and puts the zone after the options already there so that it wins', () => {
    const url = 'postgresql://u@h/d?sslmode=require&options=-c%20TimeZone%3DAsia%2FTokyo'

    expect(options(url)).toBe('-c TimeZone=Asia/Tokyo -c TimeZone=UTC')
    expect(new URL(utcSessionUrl(url)).searchParams.get('sslmode')).toBe('require')
  })
})
