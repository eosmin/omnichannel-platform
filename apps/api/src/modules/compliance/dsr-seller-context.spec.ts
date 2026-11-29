import type { PrismaService, PrismaTransaction } from '@platform/core/database'

import { inOrganizationTransaction } from './dsr-seller-context'

const ORG = 'org-1'

function fakePrisma(context: { organizationIds: string[] } | undefined) {
  const transaction = jest.fn((fn: (tx: PrismaTransaction) => Promise<unknown>) =>
    fn({} as PrismaTransaction)
  )
  const tenantTransaction = jest.fn((_: unknown, fn: () => Promise<unknown>) => fn())
  const prisma = {
    hasTenantContext: () => context !== undefined,
    currentTenantContext: () => context,
    transaction,
    tenantTransaction
  } as unknown as PrismaService
  return { prisma, transaction, tenantTransaction }
}

describe('inOrganizationTransaction', () => {
  it('joins the context of the request when it carries the organization of the guard', async () => {
    const { prisma, transaction, tenantTransaction } = fakePrisma({ organizationIds: [ORG] })
    await expect(
      inOrganizationTransaction(prisma, ORG, 'user', () => Promise.resolve('ok'))
    ).resolves.toBe('ok')
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(tenantTransaction).not.toHaveBeenCalled()
  })

  it.each([[[]], [['another-org']]])(
    'refuses to join a context that does not carry that organization (%j)',
    organizationIds => {
      const { prisma, transaction } = fakePrisma({ organizationIds })
      // Thrown at once (the callers are async, so for them it is a rejection)
      expect(() =>
        inOrganizationTransaction(prisma, ORG, 'user', () => Promise.resolve('never'))
      ).toThrow(/organization of the guard/)
      expect(transaction).not.toHaveBeenCalled()
    }
  )

  it('opens its own context for the organization when the request has none', async () => {
    const { prisma, tenantTransaction } = fakePrisma(undefined)
    await inOrganizationTransaction(prisma, ORG, 'user', () => Promise.resolve('ok'))
    expect(tenantTransaction).toHaveBeenCalledWith(
      { storeIds: [], organizationIds: [ORG], userId: 'user' },
      expect.any(Function)
    )
  })
})
