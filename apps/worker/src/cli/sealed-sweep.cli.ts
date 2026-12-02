// The command itself, loaded by sealed-sweep.main.ts: importing it validates the environment
import { NestFactory } from '@nestjs/core'

import { AuditService } from '@platform/core/audit-module'
import { CredentialCipher } from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import { SEALED_BINDING_ENABLED } from '@platform/core/domain'
import { readDeployedKeyState } from '@platform/core/http'
import { FiscalResealService } from '@platform/fiscal/runtime'

import { CredentialsResealService } from '../credentials/credentials-reseal.service'

import { parseSweepArgs, SWEEP_USAGE } from './sealed-sweep.args'
import { SealedSweepModule } from './sealed-sweep.module'
import { sweepPorts } from './sealed-sweep.ports'
import { runSealedSweep, type SweepExit } from './sealed-sweep.runner'
import { sealedSweepVerdict } from './sealed-sweep.verdict'

const write = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

export async function sealedSweep(argv: readonly string[]): Promise<SweepExit> {
  const parsed = parseSweepArgs(argv)
  if (!parsed.ok) {
    write(`refused: ${parsed.problem}`)
    write(SWEEP_USAGE)
    return 2
  }
  const app = await NestFactory.createApplicationContext(SealedSweepModule, {
    logger: false,
    abortOnError: false
  })
  try {
    const cipher = app.get(CredentialCipher, { strict: false })
    return await runSealedSweep(
      parsed.args,
      sweepPorts({
        prisma: app.get(PrismaService),
        jobContext: app.get(JobContext),
        audit: app.get(AuditService),
        credentials: app.get(CredentialsResealService),
        fiscal: app.get(FiscalResealService),
        switchOn: app.get<boolean>(SEALED_BINDING_ENABLED, { strict: false }),
        previousKey: cipher.hasPreviousKey,
        deployedKey: () => readDeployedKeyState(cipher),
        verdict: () => sealedSweepVerdict(write),
        write
      })
    )
  } finally {
    await app.close()
  }
}
