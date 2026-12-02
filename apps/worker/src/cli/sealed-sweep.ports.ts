// rls-context: the organizations are a global table (no row security); every other access happens inside `unit` (JobContext.inOrganization)
import type { AuditService } from '@platform/core/audit-module'
import type { JobContext, PrismaService } from '@platform/core/database'
import { CredentialsReseal, FiscalLimits } from '@platform/core/domain'
import type { FiscalResealService } from '@platform/fiscal/runtime'

import type { CredentialsResealService } from '../credentials/credentials-reseal.service'

import type { SweepPorts } from './sealed-sweep.runner'

export interface SweepDependencies {
  prisma: PrismaService
  jobContext: JobContext
  audit: Pick<AuditService, 'drain' | 'failedWrites'>
  credentials: CredentialsResealService
  fiscal: FiscalResealService
  switchOn: boolean
  previousKey: boolean
  deployedKey: SweepPorts['deployedKey']
  verdict: SweepPorts['verdict']
  sameDatabase: SweepPorts['sameDatabase']
  write: SweepPorts['write']
  pageSize?: number
}

// The ports of the run over the services the worker uses at night: the same logic, the same caps, the same context per unit of work
export function sweepPorts(deps: SweepDependencies): SweepPorts {
  const { prisma, jobContext, audit, credentials, fiscal } = deps
  const pageSize = deps.pageSize ?? CredentialsReseal.ORGANIZATIONS_PAGE_SIZE
  // The services log one audit entry per value sealed, after its unit, and the audit service refuses entries past its queue: waiting for
  // the writes before each unit keeps the queue short however many values an organization holds
  const unit =
    (organizationId: string, limits: { maxWait: number; timeout: number }) =>
    async <T>(work: () => Promise<T>): Promise<T> => {
      await audit.drain()
      return jobContext.inOrganization(organizationId, work, limits)
    }
  return {
    switchOn: deps.switchOn,
    previousKey: deps.previousKey,
    deployedKey: deps.deployedKey,
    verdict: deps.verdict,
    sameDatabase: deps.sameDatabase,
    auditLost: () => audit.failedWrites,
    write: deps.write,
    organizationPages: async function* () {
      let cursor: string | undefined
      for (;;) {
        const page = await prisma.client.organization.findMany({
          select: { id: true },
          orderBy: { id: 'asc' },
          take: pageSize,
          ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 })
        })
        yield page.map(organization => organization.id)
        cursor = page.at(-1)?.id
        if (page.length < pageSize) return
      }
    },
    // Counted apart from the pages, to notice a run that skipped one (numbers, not ids: see the runbook)
    organizationCount: () => prisma.client.organization.count(),
    organizationExists: async organizationId =>
      (await prisma.client.organization.findUnique({
        where: { id: organizationId },
        select: { id: true }
      })) !== null,
    // The drain is in a `finally`: an organization that stops part way has sealed values whose entries are still queued
    credentials: async (organizationId, rotate) => {
      try {
        const report = await credentials.run(
          organizationId,
          unit(organizationId, {
            maxWait: CredentialsReseal.CONTEXT_MAX_WAIT_MS,
            timeout: CredentialsReseal.CONTEXT_TIMEOUT_MS
          }),
          { bindingOnly: !rotate }
        )
        return { ...report, masked: 0, maskFailed: {} }
      } finally {
        await audit.drain()
      }
    },
    fiscal: async organizationId => {
      try {
        return await fiscal.run(
          organizationId,
          unit(organizationId, {
            maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
            timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
          })
        )
      } finally {
        await audit.drain()
      }
    }
  }
}
