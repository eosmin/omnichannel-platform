import { connectionUrls } from '@platform/core/database-testing'

import { setEnvOfSuite } from './env'

// Runs `sealedSweep()` as the command does, from an environment: the whole wiring of the command, which the suite of its pieces does not
// cover. The environment is read when the command is first imported, so a file holds ONE value of each variable parsed then.
export async function runSealedSweepCommand(
  argv: string[],
  environment: Record<string, string>
): Promise<{ code: number; output: string }> {
  setEnvOfSuite({ DATABASE_URL: connectionUrls().worker, ...environment })
  const { sealedSweep } = await import('../../apps/worker/src/cli/sealed-sweep.cli')
  let output = ''
  const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output += String(chunk)
    return true
  })
  try {
    return { code: await sealedSweep(argv), output }
  } finally {
    stdout.mockRestore()
  }
}
