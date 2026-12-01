import type { PinoLogger } from 'nestjs-pino'

import type { AuditService } from '@platform/core/audit-module'
import type { JobContext, PrismaService } from '@platform/core/database'

import { SellerRetentionEraser } from './seller-retention.eraser'

const ORGANIZATION = 'org-erase-unit'
const HASH = `s1111aaaa:${'a'.repeat(64)}`

// The function of the database answers 0 for everything it does not erase: an open request, a seal not settled, a document that is not final and, since the
// limit on its lock, a lock it could not take in 5 s. All of them are "held" (decided again tomorrow), none is a failure.
describe('SellerRetentionEraser, what a 0 of the function means', () => {
  const build = (answers: unknown[][]) => {
    const queryRaw = jest.fn()
    for (const answer of answers) queryRaw.mockResolvedValueOnce(answer)
    const log = jest.fn()
    const logger = { setContext: jest.fn(), error: jest.fn() } as unknown as PinoLogger
    const eraser = new SellerRetentionEraser(
      { client: { $queryRaw: queryRaw } } as unknown as PrismaService,
      {
        inOrganization: (_org: string, work: () => Promise<unknown>) => work()
      } as unknown as JobContext,
      { log } as unknown as AuditService,
      logger
    )
    return { eraser, log, logger }
  }

  it('counts a 0 (the lock was not taken in time) as held, not as failed, and writes no audit entry', async () => {
    const { eraser, log, logger } = build([[{ hash: HASH }], [{ n: 0 }]])
    const report = await eraser.run(ORGANIZATION)
    expect(report).toMatchObject({ considered: 1, held: 1, failed: 0, erasedRows: 0 })
    expect(log).not.toHaveBeenCalled()
    expect((logger as unknown as { error: jest.Mock }).error).not.toHaveBeenCalled()
  })

  it('counts a positive answer as erased', async () => {
    const { eraser } = build([[{ hash: HASH }], [{ n: 2 }]])
    const report = await eraser.run(ORGANIZATION)
    expect(report).toMatchObject({ erasedSellers: 1, erasedRows: 2, held: 0, failed: 0 })
  })
})
