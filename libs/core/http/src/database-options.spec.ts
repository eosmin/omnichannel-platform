import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ApiLockTimeout, JobLockTimeout } from '@platform/core/errors'

import { databaseOptionsOf, jobLockTimeoutOf } from './database-options'

const base = {
  databaseUrl: 'postgresql://app@db/platform',
  replicaUrl: undefined,
  requireContext: false,
  appRole: 'api',
  poolConnectTimeoutMs: 5_000
}

describe('what the api and the worker give their database service', () => {
  it.each(['production', 'staging', 'development'])(
    'checks the zone of the sessions when NODE_ENV is %s, and the role of the replica always',
    nodeEnv => {
      const options = databaseOptionsOf({ ...base, nodeEnv })
      expect(options.verifySessionTimeZone).toBe(true)
      expect(options.verifyReplicaRole).toBe(true)
    }
  )

  it('leaves the check off only in the suites (NODE_ENV test)', () => {
    expect(databaseOptionsOf({ ...base, nodeEnv: 'test' }).verifySessionTimeZone).toBe(false)
  })

  it('passes the urls and the context rule through', () => {
    expect(
      databaseOptionsOf({
        nodeEnv: 'production',
        databaseUrl: 'postgresql://app@db/platform',
        replicaUrl: 'postgresql://ro@replica/platform',
        requireContext: true,
        appRole: 'api',
        poolConnectTimeoutMs: 5_000
      })
    ).toMatchObject({
      databaseUrl: 'postgresql://app@db/platform',
      replicaUrl: 'postgresql://ro@replica/platform',
      requireContext: true
    })
  })

  it('gives the api the time to wait for a connection, and the worker none', () => {
    expect(
      databaseOptionsOf({
        ...base,
        nodeEnv: 'production',
        appRole: 'api',
        poolConnectTimeoutMs: 7_000
      }).connectionTimeoutMillis
    ).toBe(7_000)
    expect(
      databaseOptionsOf({
        ...base,
        nodeEnv: 'production',
        appRole: 'worker',
        poolConnectTimeoutMs: 7_000
      }).connectionTimeoutMillis
    ).toBeUndefined()
  })

  // The module that both apps load must build its options with that function: a literal in the module would skip the check with every test green
  it('is what HttpPlatformModule uses, with the NODE_ENV of the validated env', () => {
    const source = readFileSync(join(__dirname, 'http-platform.module.ts'), 'utf8')
    expect(source).toMatch(
      /DatabaseModule\.forRoot\(\s*databaseOptionsOf\(\{[^}]*nodeEnv: env\.NODE_ENV/s
    )
    expect(source).not.toMatch(/verifySessionTimeZone/)
    expect(source).not.toMatch(/connectionTimeoutMillis/)
    expect(source).toMatch(/appRole: env\.APP_ROLE/)
  })
})

describe('how long a transaction of a job waits for a lock', () => {
  it('is the default of the worker when nothing is configured, and the configured value when there is one', () => {
    expect(jobLockTimeoutOf({ appRole: 'worker', configuredMs: undefined })).toBe(JobLockTimeout.MS)
    expect(jobLockTimeoutOf({ appRole: 'worker', configuredMs: 20_000 })).toBe(20_000)
  })

  it('is the limit of the api role in the api, whatever the env says, so a listener is no looser than a request', () => {
    expect(jobLockTimeoutOf({ appRole: 'api', configuredMs: 20_000 })).toBe(ApiLockTimeout.MS)
    expect(jobLockTimeoutOf({ appRole: 'api', configuredMs: undefined })).toBe(ApiLockTimeout.MS)
  })

  it('keeps the SQL form of the default equal to its milliseconds, and between the limit of the api and the 15 s of a transaction', () => {
    expect(JobLockTimeout.SQL).toBe(`${JobLockTimeout.MS / 1000}s`)
    expect(JobLockTimeout.MS).toBeGreaterThan(ApiLockTimeout.MS)
    expect(JobLockTimeout.MS).toBeLessThan(15_000)
    expect(JobLockTimeout.MIN_MS).toBeLessThanOrEqual(JobLockTimeout.MS)
    expect(JobLockTimeout.MS).toBeLessThanOrEqual(JobLockTimeout.MAX_MS)
  })
})
