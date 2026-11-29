import {
  FiscalAnnexInvoiceStates,
  FiscalAnnexNotices,
  FiscalConflictReasons,
  FiscalDocumentStatus,
  excludedSubjectInvoiceStamp
} from '@platform/core/domain'
import type { FiscalAnnexResult } from '@platform/fiscal/runtime'

import { FiscalAnnexConstancyService } from './fiscal-annex-constancy.service'

const ORG = 'org-1'
const ANNEX = 'purchases-excluded-subject'
const PERIOD = { year: 2026, month: 10 }
const sha = (letter: string): string => letter.repeat(64)

const live = (extra: Record<string, unknown> = {}) => ({
  id: 'd1',
  purchaseId: 'p1',
  status: FiscalDocumentStatus.ACCEPTED,
  voidClaimKey: null,
  voidEventCode: null,
  updatedAt: new Date('2026-10-05T18:00:00Z'),
  ...extra
})

const file = (invoiceStamp: string, sha256 = sha('a')): FiscalAnnexResult => ({
  id: ANNEX,
  filename: 'f',
  rows: 1,
  content: '',
  sourcesSha256: sha('s'),
  purchaseDigests: [
    {
      purchaseId: 'p1',
      sha256,
      included: true,
      invoiceState: FiscalAnnexInvoiceStates.ACCEPTED,
      invoiceDocumentId: 'd1',
      invoiceStamp
    }
  ]
})

function setup(options: {
  total?: number
  documents?: ReturnType<typeof live>[]
  last?: Record<string, unknown> | null
}) {
  const written: { header: unknown[]; items: unknown[] } = { header: [], items: [] }
  const client = {
    $queryRaw: () => Promise.resolve([]),
    excludedSubjectPurchase: { count: () => Promise.resolve(options.total ?? 1) },
    fiscalDocument: { findMany: () => Promise.resolve(options.documents ?? []) },
    fiscalAnnexExport: {
      findFirst: () => Promise.resolve(options.last ?? null),
      create: (args: { data: unknown }) => {
        written.header.push(args.data)
        return Promise.resolve({ id: 'export-new' })
      }
    },
    fiscalAnnexExportPurchaseItem: {
      createMany: (args: { data: unknown[] }) => {
        written.items.push(...args.data)
        return Promise.resolve({ count: args.data.length })
      }
    }
  }
  const service = new FiscalAnnexConstancyService(
    { client } as never,
    { inOrganization: (_org: string, work: () => Promise<unknown>) => work() } as never
  )
  return { service, written }
}

const record = (service: FiscalAnnexConstancyService, read: FiscalAnnexResult) =>
  service.record(ORG, ANNEX, PERIOD, 'user-1', read, sha('c'))

describe('the constancia of the annex 5 under its lock', () => {
  it('writes the header and one item per record when the live invoice is what the file read', async () => {
    const { service, written } = setup({ documents: [live()] })
    const result = await record(service, file(excludedSubjectInvoiceStamp(live())))
    expect(result).toEqual({ exportId: 'export-new', notices: {} })
    expect(written.header).toHaveLength(1)
    expect(written.items).toEqual([
      {
        organizationId: ORG,
        exportId: 'export-new',
        purchaseId: 'p1',
        sourceSha256: sha('a'),
        invoiceState: FiscalAnnexInvoiceStates.ACCEPTED,
        invoiceDocumentId: 'd1',
        included: true
      }
    ])
  })

  it('refuses the export when the invoice moved between the read and the lock (written, held by an invalidation, made)', async () => {
    const read = file(excludedSubjectInvoiceStamp(live()))
    for (const documents of [
      [live({ updatedAt: new Date('2026-10-06T00:00:00Z') })],
      [live({ voidClaimKey: 'claim' })],
      [live({ status: FiscalDocumentStatus.QUEUED })],
      []
    ]) {
      const { service, written } = setup({ documents })
      await expect(record(service, read)).rejects.toMatchObject({
        metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
      })
      expect(written.header).toHaveLength(0)
    }
  })

  it('refuses the export when a record came into the month after the read', async () => {
    const { service, written } = setup({ total: 2, documents: [live()] })
    await expect(record(service, file(excludedSubjectInvoiceStamp(live())))).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
    })
    expect(written.header).toHaveLength(0)
  })

  it('writes nothing for the same file made from the same documents, and counts what moved otherwise', async () => {
    const stamp = excludedSubjectInvoiceStamp(live())
    const last = {
      id: 'export-old',
      contentSha256: sha('c'),
      sourcesSha256: sha('s'),
      items: [],
      purchaseItems: [{ purchaseId: 'p1', sourceSha256: sha('a') }]
    }
    const same = setup({ documents: [live()], last })
    expect(await record(same.service, file(stamp))).toEqual({
      exportId: 'export-old',
      notices: { [FiscalAnnexNotices.RE_EXPORT]: 1 }
    })
    expect(same.written.header).toHaveLength(0)
    const moved = setup({ documents: [live()], last: { ...last, sourcesSha256: sha('t') } })
    expect(await record(moved.service, file(stamp, sha('z')))).toEqual({
      exportId: 'export-new',
      notices: {
        [FiscalAnnexNotices.RE_EXPORT]: 1,
        [FiscalAnnexNotices.CHANGED_SINCE_EXPORT]: 1
      }
    })
  })

  it('keeps nothing for an annex that is made from neither receipts nor records', async () => {
    const { service, written } = setup({})
    expect(
      await record(service, {
        id: 'x',
        filename: 'f',
        rows: 0,
        content: '',
        sourcesSha256: sha('s')
      })
    ).toBeNull()
    expect(written.header).toHaveLength(0)
  })
})
