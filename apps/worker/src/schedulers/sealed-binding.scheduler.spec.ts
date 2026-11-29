import type { PinoLogger } from 'nestjs-pino'

import { JobNames, bindSealedValuesJobId } from '@platform/core/queues'

import { SealedBindingScheduler } from './sealed-binding.scheduler'

// The schedule of the binding of the sealed values (Step 7.3-S18): one job per organization, over pages, the same day asked twice is one job, and the job carries an
// id and nothing else.
describe('SealedBindingScheduler', () => {
  const logger = {
    setContext: () => undefined,
    info: jest.fn(),
    error: jest.fn()
  } as unknown as PinoLogger
  const orgs = ['org-a', 'org-b', 'org-c'].map(id => ({ id }))

  function build(enabled = true) {
    const addBulk = jest.fn().mockResolvedValue([])
    const findMany = jest.fn().mockImplementation((args: { cursor?: { id: string } }) => {
      const start =
        args.cursor === undefined ? 0 : orgs.findIndex(o => o.id === args.cursor?.id) + 1
      return Promise.resolve(orgs.slice(start, start + 2))
    })
    const scheduler = new SealedBindingScheduler(
      { withLock: (_n: string, _s: number, work: () => Promise<void>) => work() } as never,
      { addBulk } as never,
      { client: { organization: { findMany } } } as never,
      logger,
      enabled
    )
    return { scheduler, addBulk }
  }

  it('queues one job for every organization, over pages, with the day in the id and only the organization in the data', async () => {
    const { scheduler, addBulk } = build()
    const queued = await scheduler.enqueueAll(new Date('2026-11-28T05:15:00Z'), { pageSize: 2 })
    expect(queued).toBe(3)
    const jobs = (
      addBulk.mock.calls as [
        { name: string; data: unknown; opts: { jobId: string; removeOnFail: boolean } }[]
      ][]
    ).flatMap(([page]) => page)
    expect(jobs.map(j => j.data)).toEqual(orgs.map(o => ({ organizationId: o.id })))
    expect(jobs.map(j => j.opts.jobId)).toEqual(
      orgs.map(o => bindSealedValuesJobId(o.id, '2026-11-28'))
    )
    expect(jobs.every(j => j.name === JobNames.BIND_SEALED_VALUES && j.opts.removeOnFail)).toBe(
      true
    )
  })

  it('queues nothing while the switch is off', async () => {
    const { scheduler, addBulk } = build(false)
    expect(await scheduler.enqueueAll(new Date('2026-11-28T05:15:00Z'))).toBe(0)
    expect(addBulk).not.toHaveBeenCalled()
  })

  it('does not take the worker down when the queue fails', async () => {
    const { scheduler, addBulk } = build()
    addBulk.mockRejectedValueOnce(new Error('redis down'))
    await expect(scheduler.run()).resolves.toBeUndefined()
  })
})
