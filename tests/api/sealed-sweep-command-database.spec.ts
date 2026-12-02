import { connectionUrls } from '@platform/core/database-testing'

import { runSealedSweepCommand } from '../helpers/sealed-sweep-command'

describe('The command of the sealed sweep, with the switch on', () => {
  it('writes nothing when DIRECT_DATABASE_URL names another database than the one it would sweep', async () => {
    const another = new URL(connectionUrls().owner)
    another.pathname = '/postgres'

    const { code, output } = await runSealedSweepCommand(['--all', '--apply'], {
      APP_ROLE: 'worker',
      SEALED_BINDING_ENABLED: 'true',
      DIRECT_DATABASE_URL: another.toString()
    })

    expect(code).toBe(2)
    expect(output).toContain('Nothing was written')
    expect(output).not.toContain('scanned=')
  })
})
