import type { PinoLogger } from 'nestjs-pino'

import type { AuditService } from '@platform/core/audit-module'
import type { JobContext, PrismaService } from '@platform/core/database'

import { SellerRetentionEraser } from './seller-retention.eraser'

const ORGANIZATION = 'org-erase-unit'
const HASH = `s1111aaaa:${'a'.repeat(64)}`

// The function of the database answers 0 for everything it decides not to erase (an open request, a seal not settled, a document that is not final, the
// clock): "held", decided again tomorrow. It answers -1 when a lock of its body could not be taken in 5 s (an api session idle in a transaction): every other
// hash of the organization would wait the same 5 s behind it, so the run of that organization stops there instead of keeping a slot of the queue for hours.
describe('SellerRetentionEraser, what the answers of the function mean', () => {
  const build = (answers: unknown[][]) => {
    const queryRaw = jest.fn()
    for (const answer of answers) queryRaw.mockResolvedValueOnce(answer)
    const log = jest.fn().mockResolvedValue(undefined)
    const logger = {
      setContext: jest.fn(),
      error: jest.fn(),
      warn: jest.fn()
    } as unknown as PinoLogger
    const eraser = new SellerRetentionEraser(
      { client: { $queryRaw: queryRaw } } as unknown as PrismaService,
      {
        inOrganization: (_org: string, work: () => Promise<unknown>) => work()
      } as unknown as JobContext,
      { logInTransaction: log } as unknown as AuditService,
      logger
    )
    return {
      eraser,
      log,
      queryRaw,
      logger: logger as unknown as { error: jest.Mock; warn: jest.Mock }
    }
  }

  it('counts a 0 (a decision: not now) as held, not as failed, and writes no audit entry', async () => {
    const { eraser, log, logger } = build([[{ hash: HASH }], [{ n: 0 }]])
    const report = await eraser.run(ORGANIZATION)
    expect(report).toMatchObject({
      considered: 1,
      held: 1,
      lockGaveUp: 0,
      failed: 0,
      erasedRows: 0
    })
    expect(report.truncated).toBe(false)
    expect(log).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('counts a positive answer as erased', async () => {
    const { eraser, log } = build([[{ hash: HASH }], [{ n: 2 }]])
    const report = await eraser.run(ORGANIZATION)
    expect(report).toMatchObject({ erasedSellers: 1, erasedRows: 2, held: 0, failed: 0 })
    expect(log.mock.calls).toEqual([
      [
        expect.objectContaining({
          organizationId: ORGANIZATION,
          metadata: { sellers: 1, purchases: 2 }
        })
      ]
    ])
  })

  it('stops the run of the organization at the first -1 (lock not taken in time): held, not failed, warned, and the next hashes are not asked', async () => {
    const second = `s1111aaaa:${'b'.repeat(64)}`
    const { eraser, log, queryRaw, logger } = build([
      [{ hash: HASH }, { hash: second }],
      [{ n: -1 }]
    ])
    const report = await eraser.run(ORGANIZATION)
    expect(report).toMatchObject({
      considered: 1,
      held: 1,
      lockGaveUp: 1,
      failed: 0,
      truncated: true
    })
    // one query for the page and one for the first hash: the second is never asked
    expect(queryRaw).toHaveBeenCalledTimes(2)
    expect(log).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })

  const hashes = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ hash: `s1111aaaa:${String(i).repeat(64)}` }))
  const erased = [{ n: 1 }]

  it('goes on to the next seller when the erasure of one fails', async () => {
    const { eraser, queryRaw } = build([hashes(2)])
    queryRaw.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(erased)
    expect(await eraser.run(ORGANIZATION)).toMatchObject({
      considered: 2,
      failed: 1,
      erasedSellers: 1,
      truncated: false
    })
  })

  it('stops the run after three records in a row that cannot be written', async () => {
    const { eraser, log } = build([hashes(4), erased, erased, erased, erased])
    log.mockRejectedValue(new Error('refused'))
    expect(await eraser.run(ORGANIZATION)).toMatchObject({
      considered: 3,
      failed: 3,
      erasedSellers: 0,
      truncated: true
    })
  })

  it('does not stop while the failed records are not in a row: one slow seller does not hold the rest', async () => {
    const { eraser, log } = build([hashes(5), erased, erased, erased, erased, erased])
    const refused = new Error('refused')
    log
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(refused)
      .mockRejectedValueOnce(refused)
    expect(await eraser.run(ORGANIZATION)).toMatchObject({
      considered: 5,
      failed: 4,
      erasedSellers: 1,
      truncated: false
    })
  })

  it('does not stop for failures that are not of the record, however many in a row', async () => {
    const { eraser, queryRaw } = build([hashes(4)])
    queryRaw.mockRejectedValue(new Error('lock'))
    expect(await eraser.run(ORGANIZATION)).toMatchObject({
      considered: 4,
      failed: 4,
      truncated: false
    })
  })

  it.each([
    ['a seller that is held', () => Promise.resolve([{ n: 0 }])],
    ['an erasure that fails', () => Promise.reject(new Error('lock'))]
  ])(
    'starts the count again after %s: only records IN A ROW stop the run',
    async (_name, third) => {
      const { eraser, queryRaw, log } = build([hashes(5)])
      queryRaw
        .mockResolvedValueOnce(erased)
        .mockResolvedValueOnce(erased)
        .mockImplementationOnce(third)
        .mockResolvedValueOnce(erased)
        .mockResolvedValueOnce(erased)
      log.mockRejectedValue(new Error('refused'))
      expect(await eraser.run(ORGANIZATION)).toMatchObject({ considered: 5, truncated: false })
    }
  )
})
