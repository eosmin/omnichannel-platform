import { FiscalAnnexLocks, FiscalConflictReasons, FiscalLimits } from '@platform/core/domain'

import { holdingMonth } from './fiscal-annex-month-hold'

const ORGANIZATION = 'org-1'
const PERIOD = { year: 2026, month: 3 }
const FILE = { filename: 'f.csv', content: 'a', rows: 1 }

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface Pending {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

// The hold with its collaborators replaced: `work` hangs until the test lets it go, and the lock of the month is granted unless the test says it
// is held (the real lock is proved in tests/api/purchases.spec.ts)
function setup(options: { lockGranted?: () => boolean } = {}) {
  const pending: Pending[] = []
  const build = jest.fn(
    () =>
      new Promise<typeof FILE>((resolve, reject) => {
        pending.push({ resolve: () => resolve(FILE), reject })
      })
  )
  const queryRaw = jest.fn(() => Promise.resolve([{ got: options.lockGranted?.() ?? true }]))
  const prisma = { client: { $queryRaw: queryRaw } } as never
  const jobContext = {
    inOrganization: (_organizationId: string, work: () => Promise<unknown>) => work()
  } as never
  const run = () => holdingMonth(jobContext, prisma, ORGANIZATION, PERIOD, build)
  return { run, pending, build, queryRaw }
}

describe('holdingMonth, the exports a process holds at once', () => {
  const MAX = FiscalLimits.ANNEX_EXPORT_MAX_CONCURRENT

  it('answers 409 annex_in_progress to the export past the bound and counts it again once the others end', async () => {
    const { run, pending, build } = setup()
    const first = Array.from({ length: MAX }, () => run())
    await tick()
    expect(build).toHaveBeenCalledTimes(MAX)

    const over = run()
    await expect(over).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_IN_PROGRESS }
    })
    expect(build).toHaveBeenCalledTimes(MAX)

    pending.forEach(entry => entry.resolve())
    await Promise.all(first)

    // Every hold was given back: the same number can start again
    pending.length = 0
    const again = Array.from({ length: MAX }, () => run())
    await tick()
    expect(build).toHaveBeenCalledTimes(MAX * 2)
    pending.forEach(entry => entry.resolve())
    await Promise.all(again)
  })

  it('gives the hold back when the build fails', async () => {
    const { run, pending, build } = setup()
    const failing = Array.from({ length: MAX }, () => run())
    await tick()
    pending.forEach(entry => entry.reject(new Error('build failed')))
    await Promise.all(failing.map(attempt => expect(attempt).rejects.toThrow('build failed')))

    pending.length = 0
    const again = Array.from({ length: MAX }, () => run())
    await tick()
    expect(build).toHaveBeenCalledTimes(MAX * 2)
    pending.forEach(entry => entry.resolve())
    await Promise.all(again)
  })

  it('answers 409 and builds nothing when the lock of the month is held elsewhere, and gives the hold back', async () => {
    let granted = false
    const { run, build, pending, queryRaw } = setup({ lockGranted: () => granted })
    await expect(run()).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_IN_PROGRESS }
    })
    expect(build).not.toHaveBeenCalled()
    expect(queryRaw).toHaveBeenCalledTimes(1)
    granted = true
    const free = Array.from({ length: MAX }, () => run())
    await tick()
    expect(build).toHaveBeenCalledTimes(MAX)
    pending.forEach(entry => entry.resolve())
    await Promise.all(free)
  })

  it('answers 409 when the hold ends before it is read that the lock was not given', async () => {
    const prisma = { client: { $queryRaw: jest.fn() } } as never
    // The unit ends without ever asking for the lock: nothing answered, nothing failed
    const jobContext = { inOrganization: () => Promise.resolve() } as never
    const work = jest.fn(() => Promise.resolve('file'))
    await expect(
      holdingMonth(jobContext, prisma, ORGANIZATION, PERIOD, work)
    ).rejects.toMatchObject({ metadata: { reason: FiscalConflictReasons.ANNEX_IN_PROGRESS } })
    expect(work).not.toHaveBeenCalled()
  })

  it('keeps the lock of the month apart from the one of the constancy', () => {
    expect(FiscalAnnexLocks.exportMonth(ORGANIZATION, 2026, 3)).not.toBe(
      FiscalAnnexLocks.constancy(ORGANIZATION)
    )
    expect(FiscalAnnexLocks.exportMonth(ORGANIZATION, 2026, 3)).not.toBe(
      FiscalAnnexLocks.exportMonth(ORGANIZATION, 2026, 4)
    )
  })
})
