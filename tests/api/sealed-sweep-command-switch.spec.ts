import { connectionUrls } from '@platform/core/database-testing'

import { unsetEnvOfSuite } from '../helpers/env'
import { runSealedSweepCommand } from '../helpers/sealed-sweep-command'

describe('The command of the sealed sweep, with the switch off', () => {
  const environment = {
    APP_ROLE: 'worker',
    SEALED_BINDING_ENABLED: 'false',
    DIRECT_DATABASE_URL: connectionUrls().owner
  }

  const withoutRole = {
    SEALED_BINDING_ENABLED: environment.SEALED_BINDING_ENABLED,
    DIRECT_DATABASE_URL: environment.DIRECT_DATABASE_URL
  }

  it('refuses to apply, and takes the switch from its environment', async () => {
    const { code, output } = await runSealedSweepCommand(['--all', '--apply'], environment)

    expect(code).toBe(2)
    expect(output).toContain('refused: SEALED_BINDING_ENABLED')
  })

  // Unset is the realistic mistake: the schema would default it to the api. The variable is read live, after the command is loaded
  it.each(['api', undefined])('refuses an environment whose APP_ROLE is %s', async role => {
    if (role === undefined) unsetEnvOfSuite('APP_ROLE')
    const { code, output } = await runSealedSweepCommand(
      ['--all'],
      role === undefined ? withoutRole : { ...environment, APP_ROLE: role }
    )

    expect(code).toBe(2)
    expect(output).toContain('refused: APP_ROLE must be worker')
    expect(output).not.toContain('counted in')
  })
})
