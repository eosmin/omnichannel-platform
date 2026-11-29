import { InjectQueue } from '@nestjs/bullmq'
import { Injectable } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import type { Queue } from 'bullmq'
import { PinoLogger } from 'nestjs-pino'

import { PrismaService } from '@platform/core/database'
import { SellerIndexSweep } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import {
  JobNames,
  LockNames,
  QueueNames,
  type SellerIndexSweepJob,
  sellerIndexSweepJobId,
  Schedules
} from '@platform/core/queues'

import { LeaderLockService } from './leader-lock.service'

// rls-context: the organizations are a global table (no row security); the job opens the context of its organization

const LOCK_SECONDS = 600
const DAY_LENGTH = 10 // "2026-11-12" in an ISO date

// Daily at 04:55 UTC, on one replica: one job per organization that makes the blind index of the sellers of its purchases from an excluded subject
// (Step 7.2). The job is the heavy-processing job, so a slow organization does not hold the lock of the schedule; an organization with nothing to do
// reads one empty page.
@Injectable()
export class SellerIndexScheduler {
  constructor(
    private readonly locks: LeaderLockService,
    @InjectQueue(QueueNames.HEAVY_PROCESSING)
    private readonly heavyQueue: Queue<SellerIndexSweepJob>,
    private readonly prisma: PrismaService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(SellerIndexScheduler.name)
  }

  @Cron(Schedules.SELLER_INDEX_SWEEP)
  async run(): Promise<void> {
    try {
      await this.locks.withLock(LockNames.SELLER_INDEX_SWEEP, LOCK_SECONDS, async () => {
        const queued = await this.enqueueAll(new Date())
        if (queued > 0)
          this.logger.info({ offered: queued }, 'the seller index was offered to the queue')
      })
    } catch (error) {
      // A cron that throws must not take the worker down; tomorrow it tries again
      this.logger.error({ errorName: errorName(error) }, 'the seller index was not queued')
    }
  }

  // The job id carries the organization and the UTC day: the same day asked twice is one job, whatever the replica
  async enqueueAll(now: Date, options: { pageSize?: number } = {}): Promise<number> {
    const pageSize = options.pageSize ?? SellerIndexSweep.ORGANIZATIONS_PAGE_SIZE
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
            name: JobNames.SELLER_INDEX_SWEEP,
            data: { organizationId: organization.id },
            opts: {
              jobId: sellerIndexSweepJobId(organization.id, day),
              attempts: SellerIndexSweep.JOB_ATTEMPTS,
              backoff: { type: 'exponential' as const, delay: SellerIndexSweep.JOB_BACKOFF_MS },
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
