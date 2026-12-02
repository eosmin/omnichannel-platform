import { connectionUrls } from '@platform/core/database-testing'

import { runSealedSweepCommand } from '../helpers/sealed-sweep-command'

describe('The command of the sealed sweep, with the switch off', () => {
  const environment = {
    APP_ROLE: 'worker',
    SEALED_BINDING_ENABLED: 'false',
    DIRECT_DATABASE_URL: connectionUrls().owner
  }

  it('refuses to apply, and takes the switch from its environment', async () => {
    const { code, output } = await runSealedSweepCommand(['--all', '--apply'], environment)

    expect(code).toBe(2)
    expect(output).toContain('refused: SEALED_BINDING_ENABLED')
  })

  it.each(['api', ''])('refuses an environment whose APP_ROLE is "%s"', async role => {
    const { code, output } = await runSealedSweepCommand(['--all'], {
      ...environment,
      APP_ROLE: role
    })

    expect(code).toBe(2)
    expect(output).toContain('refused: APP_ROLE must be worker')
    expect(output).not.toContain('counted in')
  })
})
