import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { databaseOptionsOf } from './database-options'

const base = {
  databaseUrl: 'postgresql://app@db/platform',
  replicaUrl: undefined,
  requireContext: false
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
        requireContext: true
      })
    ).toMatchObject({
      databaseUrl: 'postgresql://app@db/platform',
      replicaUrl: 'postgresql://ro@replica/platform',
      requireContext: true
    })
  })

  // The module that both apps load must build its options with that function: a literal in the module would skip the check with every test green
  it('is what HttpPlatformModule uses, with the NODE_ENV of the validated env', () => {
    const source = readFileSync(join(__dirname, 'http-platform.module.ts'), 'utf8')
    expect(source).toMatch(
      /DatabaseModule\.forRoot\(\s*databaseOptionsOf\(\{[^}]*nodeEnv: env\.NODE_ENV/s
    )
    expect(source).not.toMatch(/verifySessionTimeZone/)
  })
})
