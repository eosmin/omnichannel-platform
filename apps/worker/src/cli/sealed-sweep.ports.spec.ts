import type { JobContext, PrismaService } from '@platform/core/database'
import type { FiscalResealService } from '@platform/fiscal/runtime'

import type { CredentialsResealService } from '../credentials/credentials-reseal.service'

import { sweepPorts } from './sealed-sweep.ports'

// Each service logs one audit entry per value, after the unit of that value: this stands for both
async function sweepValues(
  unit: <T>(work: () => Promise<T>) => Promise<T>,
  log: () => void
): Promise<void> {
  for (let i = 0; i < 1500; i += 1) {
    await unit(() => Promise.resolve(undefined))
    log()
  }
}

describe('The ports of the sealed sweep', () => {
  it.each(['credentials', 'fiscal'] as const)(
    'never leaves the audit queue growing while the %s are swept, and ends with it empty',
    async kind => {
      let pending = 0
      let peak = 0
      const log = (): void => {
        pending += 1
        peak = Math.max(peak, pending)
      }
      const service = {
        run: async (_id: string, unit: <T>(work: () => Promise<T>) => Promise<T>) => {
          await sweepValues(unit, log)
          return { scanned: 0, resealed: 0, masked: 0, conflicts: 0, failed: {}, truncated: false }
        }
      }
      const ports = sweepPorts({
        prisma: {} as PrismaService,
        jobContext: {
          inOrganization: (_id: string, work: () => Promise<unknown>) => work()
        } as unknown as JobContext,
        audit: {
          failedWrites: 0,
          drain: () => {
            pending = 0
            return Promise.resolve()
          }
        },
        credentials: service as unknown as CredentialsResealService,
        fiscal: service as unknown as FiscalResealService,
        switchOn: true,
        previousKey: false,
        deployedKey: () => Promise.resolve('none'),
        verdict: () => Promise.resolve(0),
        sameDatabase: () => Promise.resolve(true),
        write: () => undefined
      })

      await (kind === 'credentials' ? ports.credentials('org', false) : ports.fiscal('org'))

      expect(peak).toBe(1)
      expect(pending).toBe(0)
    }
  )
})
