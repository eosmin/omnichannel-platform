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

// The table of organizations as the cursor of Prisma pages it
function organizationsOf(ids: string[]): PrismaService {
  return {
    client: {
      organization: {
        count: () => Promise.resolve(ids.length),
        findMany: (query: { take: number; cursor?: { id: string }; skip?: number }) => {
          const from =
            query.cursor === undefined ? 0 : ids.indexOf(query.cursor.id) + (query.skip ?? 0)
          return Promise.resolve(ids.slice(from, from + query.take).map(id => ({ id })))
        }
      }
    }
  } as unknown as PrismaService
}

describe('The pages of organizations of the sealed sweep', () => {
  it.each([0, 1, 2, 3, 4, 5, 7])(
    'walks every one of %i organizations exactly once',
    async total => {
      const ids = Array.from({ length: total }, (_, i) => `org-${i}`)
      const ports = sweepPorts({
        prisma: organizationsOf(ids),
        pageSize: 2
      } as unknown as Parameters<typeof sweepPorts>[0])

      const seen: string[] = []
      let pages = 0
      for await (const page of ports.organizationPages()) {
        seen.push(...page)
        pages += 1
        if (pages > total + 1) throw new Error('the pages do not end')
      }

      expect(seen).toEqual(ids)
      expect(await ports.organizationCount()).toBe(total)
    }
  )
})

describe('The audit of a sweep that stops part way', () => {
  it.each(['credentials', 'fiscal'] as const)(
    'waits for the writes already queued when the %s throw',
    async kind => {
      let drained = 0
      const service = { run: () => Promise.reject(new Error('stopped')) }
      const ports = sweepPorts({
        audit: {
          failedWrites: 0,
          drain: () => {
            drained += 1
            return Promise.resolve()
          }
        },
        jobContext: {},
        credentials: service,
        fiscal: service
      } as unknown as Parameters<typeof sweepPorts>[0])

      await expect(
        kind === 'credentials' ? ports.credentials('org', false) : ports.fiscal('org')
      ).rejects.toThrow('stopped')

      expect(drained).toBe(1)
    }
  )
})
