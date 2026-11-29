import type { AuditService } from '@platform/core/audit-module'
import type { PrismaService } from '@platform/core/database'

import { NotesService } from './notes.service'

const STORE = 'store-1'
const CUSTOMER = 'customer-1'

const note = (index: number) => ({
  id: `00000000-0000-4000-8000-00000000000${index}`,
  authorId: 'author',
  content: `note ${index}`,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index))
})

function build(rows: ReturnType<typeof note>[]) {
  const findMany = jest.fn(() => Promise.resolve(rows))
  const prisma = {
    client: {
      customer: { findFirst: jest.fn(() => Promise.resolve({ id: CUSTOMER })) },
      customerNote: { findMany }
    }
  } as unknown as PrismaService
  return { service: new NotesService(prisma, {} as AuditService), findMany }
}

describe('NotesService.list', () => {
  it('reads one row more than the page to know whether there is another page, and no more', async () => {
    const { service, findMany } = build([note(3), note(2), note(1)])

    await service.list(STORE, CUSTOMER, { limit: 2 })

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }))
  })

  it('answers the rows of the page, the cursor of its last row and that there is more', async () => {
    const { service } = build([note(3), note(2), note(1)])

    const page = await service.list(STORE, CUSTOMER, { limit: 2 })

    expect(page.data.map(row => row.content)).toEqual(['note 3', 'note 2'])
    expect(page.hasMore).toBe(true)
    expect(page.nextCursor).not.toBeNull()
  })

  it('has no cursor and no more on the last page', async () => {
    const { service } = build([note(2), note(1)])

    const page = await service.list(STORE, CUSTOMER, { limit: 2 })

    expect(page.data).toHaveLength(2)
    expect(page.hasMore).toBe(false)
    expect(page.nextCursor).toBeNull()
  })

  it('starts strictly after the cursor, in (date, id) order', async () => {
    const { service, findMany } = build([])
    const createdAt = new Date('2026-01-01T00:00:05.000Z')
    const id = '00000000-0000-4000-8000-000000000005'

    await service.list(STORE, CUSTOMER, { limit: 10, cursor: { createdAt, id } })

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          customerId: CUSTOMER,
          OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }]
        }
      })
    )
  })
})
