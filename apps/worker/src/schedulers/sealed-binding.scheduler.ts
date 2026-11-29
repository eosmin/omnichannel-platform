import { InjectQueue } from '@nestjs/bullmq'
import { Inject, Injectable } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import type { Queue } from 'bullmq'
import { PinoLogger } from 'nestjs-pino'

import { PrismaService } from '@platform/core/database'
import { CredentialsReseal, SEALED_BINDING_SWEEP_ENABLED } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import {
  JobNames,
  LockNames,
  QueueNames,
  bindSealedValuesJobId,
  type BindSealedValuesJob,
  Schedules
} from '@platform/core/queues'

import { LeaderLockService } from './leader-lock.service'

// rls-context: the organizations are a global table (no row security); the job opens the context of its organization

const LOCK_SECONDS = 600
const DAY_LENGTH = 10 // "2026-11-12" in an ISO date

// Daily at 05:15 UTC, on one replica, with or without a previous key, and ONLY with `SEALED_BINDING_SWEEP_ENABLED` on (Step 7.3-S18): one job per organization that gives every value of a bound
// sealed column the associated data that ties it to its row. An organization with nothing left to bind reads its bound columns and does no
// writes. The job is the heavy-processing job, so a slow organization does not hold the lock of the schedule.
@Injectable()
export class SealedBindingScheduler {
  constructor(
    private readonly locks: LeaderLockService,
    @InjectQueue(QueueNames.HEAVY_PROCESSING)
    private readonly heavyQueue: Queue<BindSealedValuesJob>,
    private readonly prisma: PrismaService,
    private readonly logger: PinoLogger,
    @Inject(SEALED_BINDING_SWEEP_ENABLED) private readonly enabled: boolean
  ) {
    this.logger.setContext(SealedBindingScheduler.name)
  }

  @Cron(Schedules.BIND_SEALED_VALUES)
  async run(): Promise<void> {
    try {
      await this.locks.withLock(LockNames.BIND_SEALED_VALUES, LOCK_SECONDS, async () => {
        const queued = await this.enqueueAll(new Date())
        if (queued > 0)
          this.logger.info(
            { offered: queued },
            'the binding of the sealed values was offered to the queue'
          )
      })
    } catch (error) {
      // A cron that throws must not take the worker down; tomorrow it tries again
      this.logger.error(
        { errorName: errorName(error) },
        'the binding of the sealed values was not queued'
      )
    }
  }

  // The job id carries the organization and the UTC day: the same day asked twice is one job, whatever the replica
  async enqueueAll(now: Date, options: { pageSize?: number } = {}): Promise<number> {
    // Off until the owner turns it on (every worker replica must open a bound value first): nothing is queued
    if (!this.enabled) return 0
    const pageSize = options.pageSize ?? CredentialsReseal.ORGANIZATIONS_PAGE_SIZE
    const day = now.toISOString().slice(0, DAY_LENGTH)
    let queued = 0
    let cursor: string | undefined
    for (;;) {
      const page = await this.prisma.client.organization.findMany({
        select: { id: true },
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 })
      })
      if (page.length > 0) {
        await this.heavyQueue.addBulk(
          page.map(organization => ({
            name: JobNames.BIND_SEALED_VALUES,
            data: { organizationId: organization.id },
            opts: {
              jobId: bindSealedValuesJobId(organization.id, day),
              attempts: CredentialsReseal.JOB_ATTEMPTS,
              backoff: { type: 'exponential' as const, delay: CredentialsReseal.JOB_BACKOFF_MS },
              // The job data is only an id, but a failed job must not stay to block the same day
              removeOnFail: true
            }
          }))
        )
        queued += page.length
      }
      if (page.length < pageSize) break
      cursor = page.at(-1)?.id
    }
    return queued
  }
}
