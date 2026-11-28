import type { JobContext, PrismaService } from '@platform/core/database'
import { FiscalAnnexLocks, FiscalConflictReasons, FiscalLimits } from '@platform/core/domain'
import { resourceConflict } from '@platform/core/errors'

// The exports holding a month in this process: each one keeps a connection and a file in memory, so their number is bounded (the pool is shared
// with every request). One more than the bound is answered like a month that is being made
let holding = 0

const monthInProgress = (message = 'an annex of the organization is being made') =>
  resourceConflict(message, { reason: FiscalConflictReasons.ANNEX_IN_PROGRESS })

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error('the lock of the month failed', { cause: error })

// Runs the work while a transaction of its own holds the advisory lock of the organization and the month. That transaction does nothing
// else (the work reads and writes in its own units), so it holds no row lock; it ends when the work does, and its lock goes with it. Who
// does not get the lock is answered with 409 and never waits
export async function holdingMonth<T>(
  jobContext: JobContext,
  prisma: PrismaService,
  organizationId: string,
  period: { year: number; month: number },
  work: () => Promise<T>
): Promise<T> {
  if (holding >= FiscalLimits.ANNEX_EXPORT_MAX_CONCURRENT) {
    throw monthInProgress('too many annexes are being made')
  }
  holding += 1
  try {
    return await holdingMonthOnce(jobContext, prisma, organizationId, period, work)
  } finally {
    holding -= 1
  }
}

async function holdingMonthOnce<T>(
  jobContext: JobContext,
  prisma: PrismaService,
  organizationId: string,
  period: { year: number; month: number },
  work: () => Promise<T>
): Promise<T> {
  const scope = FiscalAnnexLocks.exportMonth(organizationId, period.year, period.month)
  let release: () => void = () => undefined
  let answer: (got: boolean) => void = () => undefined
  const done = new Promise<void>(resolve => {
    release = resolve
  })
  const answered = new Promise<boolean>(resolve => {
    answer = resolve
  })
  const holder = jobContext
    .inOrganization(
      organizationId,
      async () => {
        const [row] = await prisma.client.$queryRaw<{ got: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${scope}, 0)) AS got`
        const got = row?.got === true
        answer(got)
        if (got) await done
      },
      { maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS, timeout: FiscalLimits.ANNEX_EXPORT_HOLD_MS }
    )
    .then(
      () => null,
      (error: unknown) => ({ error })
    )
  const first = await Promise.race([
    answered.then(got => ({ got })),
    holder.then(failed => ({ failed }))
  ])
  if ('failed' in first) {
    // The hold ended before it was read that the lock was not given: it is the same answer as a month that is held. Only a hold that
    // failed says why
    if (first.failed === null) throw monthInProgress()
    throw asError(first.failed.error)
  }
  if (!first.got) {
    await holder
    throw monthInProgress()
  }
  let result: T
  try {
    result = await work()
  } finally {
    release()
  }
  // The hold is over: when it failed on the way out (its time ran out, the connection dropped) the constancia is already written and the
  // file is whole, so it is handed over and audited: the locks of the writes (the constancy one) were taken by the write itself
  await holder
  return result
}
