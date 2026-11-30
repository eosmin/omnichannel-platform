import { Injectable } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { PinoLogger } from 'nestjs-pino'

import { errorName } from '@platform/core/errors'
import { LockNames, Schedules } from '@platform/core/queues'

import { DsrExportRunner } from '../compliance/dsr-export.runner'
import { DsrSellerExportRunner } from '../compliance/dsr-seller-export.runner'

import { LeaderLockService } from './leader-lock.service'

const LOCK_SECONDS = 1800
// The sweep starts no request in the last minutes of its lock
const TIME_BUDGET_MS = (LOCK_SECONDS - 120) * 1000

// Daily, on one replica: the approved access and portability exports are made and the expired files deleted (Step 7.2-H2b-2)
@Injectable()
export class DsrExportScheduler {
  constructor(
    private readonly locks: LeaderLockService,
    private readonly runner: DsrExportRunner,
    private readonly sellerRunner: DsrSellerExportRunner,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(DsrExportScheduler.name)
  }

  @Cron(Schedules.EXPORT_DSR_REQUESTS)
  async run(): Promise<void> {
    try {
      await this.locks.withLock(LockNames.EXPORT_DSR_REQUESTS, LOCK_SECONDS, async () => {
        // ONE deadline for both sweeps (the lock is one). The seller sweep goes first: it is short (few requests, a legal deadline each) and a
        // backlog of customer exports that uses the whole budget must not leave it with no time. Each sweep on its own: one that throws does not
        // keep the other from running tonight.
        const until = Date.now() + TIME_BUDGET_MS
        try {
          const sellerReport = await this.sellerRunner.run(until)
          if (sellerReport.failed > 0) {
            this.logger.warn(
              sellerReport,
              'some seller data exports failed; the next run retries them'
            )
          }
        } catch (error) {
          this.logger.error(
            { errorName: errorName(error) },
            'the export of the seller data requests failed'
          )
        }
        const report = await this.runner.run(until)
        if (report.failed > 0) {
          this.logger.warn(report, 'some data exports failed; the next run retries them')
        }
      })
    } catch (error) {
      // A cron that throws must not take the worker down; the next day tries again
      this.logger.error({ errorName: errorName(error) }, 'the export of data requests failed')
    }
  }
}
