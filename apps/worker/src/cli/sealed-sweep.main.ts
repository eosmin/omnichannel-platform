// `pnpm sealed:sweep`: an operator runs the sweeps of the sealed values now, without waiting for the night and without starting the worker
// (docs/CREDENTIALS_KEY_ROTATION_RUNBOOK.md). It runs with the environment of the worker. Exit 0: nothing is left; 1: something is left or a
// value failed; 2: it could not do its work.
import '../utc-timezone'

import { describeFailure } from './sealed-sweep.failure'

// Loaded here and not imported above: the environment is validated when the command is imported, and an invalid one is exit 2, not the 1 of
// an uncaught error (which would read as "something is left")
import('./sealed-sweep.cli')
  .then(({ sealedSweep }) => sealedSweep(process.argv.slice(2)))
  .then(
    code => process.exit(code),
    (error: unknown) => {
      // The environment errors name variables and never their values; any other message may carry a URL with its password, or a row
      const detail =
        error instanceof Error && error.message.startsWith('Invalid environment variables:')
          ? `\n${error.message}`
          : ''
      process.stdout.write(`could not run: ${describeFailure(error)}${detail}\n`)
      process.exit(2)
    }
  )
