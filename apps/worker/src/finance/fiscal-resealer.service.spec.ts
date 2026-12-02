import type { PinoLogger } from 'nestjs-pino'

import type { JobContext, PrismaService } from '@platform/core/database'
import { FiscalLimits } from '@platform/core/domain'
import type { FiscalResealService } from '@platform/fiscal/runtime'

import { FiscalResealer } from './fiscal-resealer.service'

// Only the classes Nest injects by: their libraries read the environment on import, which a unit test does not have
jest.mock('@platform/core/database', () => ({ JobContext: class {}, PrismaService: class {} }))
jest.mock('@platform/fiscal/runtime', () => ({ FiscalResealService: class {} }))

type Unit = (work: () => Promise<unknown>) => Promise<unknown>

// Without these limits every unit of the re-seal would run with the default wait and timeout of Prisma, which a loaded database or a large
// page passes
describe('The units of work of the nightly re-seal of the fiscal values', () => {
  const inOrganization = jest.fn((_organizationId: string, work: () => Promise<unknown>) => work())
  const reseal = {
    run: async (_organizationId: string, unit: Unit) => {
      await unit(() => Promise.resolve(undefined))
      return {
        enabled: false,
        scanned: 0,
        current: 0,
        resealed: 0,
        masked: 0,
        maskFailed: {},
        conflicts: 0,
        failed: {},
        truncated: false
      }
    }
  }
  const resealer = new FiscalResealer(
    reseal as unknown as FiscalResealService,
    {
      client: { financeSettings: { findUnique: () => Promise.resolve(null) } }
    } as unknown as PrismaService,
    { inOrganization } as unknown as JobContext,
    { setContext: () => undefined } as unknown as PinoLogger
  )
  const limits = {
    maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
    timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
  }

  beforeEach(() => inOrganization.mockClear())

  it.each(['reconcile', 'bindWithoutBooks', 'reconcileWithoutBooks'] as const)(
    'open each one of %s with the wait and the timeout of the fiscal context',
    async entry => {
      await resealer[entry]('org')

      // The read of the books, when there is one, has no limits of its own: the unit of the re-seal is the last
      expect(inOrganization).toHaveBeenLastCalledWith('org', expect.any(Function), limits)
    }
  )
})
