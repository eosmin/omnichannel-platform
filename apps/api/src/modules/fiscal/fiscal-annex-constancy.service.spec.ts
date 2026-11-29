import {
  FiscalAnnexInvoiceStates,
  FiscalAnnexLimits,
  FiscalAnnexNotices,
  FiscalConflictReasons,
  FiscalDocumentStatus,
  excludedSubjectInvoiceStamp,
  excludedSubjectInvoicesStamp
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
  replacesDocumentId: null as string | null,
  issuedAt: new Date('2026-10-05T18:00:00Z') as Date | null,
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
  receipts?: number
  documents?: ReturnType<typeof live>[]
  voided?: { purchaseId: string }[]
  last?: Record<string, unknown> | null
}) {
  const written: { header: unknown[]; items: unknown[] } = { header: [], items: [] }
  const client = {
    $queryRaw: () => Promise.resolve([]),
    excludedSubjectPurchase: { count: () => Promise.resolve(options.total ?? 1) },
    excludedSubjectPurchaseVoid: { findMany: () => Promise.resolve(options.voided ?? []) },
    purchaseReceipt: { count: () => Promise.resolve(options.receipts ?? 1) },
    purchaseReceiptDocument: { findMany: () => Promise.resolve([]) },
    fiscalDocument: { findMany: () => Promise.resolve(options.documents ?? []) },
    fiscalAnnexExport: {
      findFirst: () => Promise.resolve(options.last ?? null),
      create: (args: { data: unknown }) => {
        written.header.push(args.data)
        return Promise.resolve({ id: 'export-new' })
      }
    },
    fiscalAnnexExportItem: {
      createMany: (args: { data: unknown[] }) => Promise.resolve({ count: args.data.length })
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

  it('refuses the export when the invoice moved between the read and the lock (issued, held by an invalidation, made)', async () => {
    const read = file(excludedSubjectInvoiceStamp(live()))
    for (const documents of [
      [live({ issuedAt: new Date('2026-10-06T00:00:00Z') })],
      [live({ voidClaimKey: 'claim' })],
      [live({ voidEventCode: 'event' })],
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

  it('refuses the export when a substitute was made first after the read, and accepts it when the read already held both', async () => {
    const original = live()
    const substitute = live({ id: 'd0', replacesDocumentId: 'd1' })
    const { service, written } = setup({ documents: [original, substitute] })
    await expect(
      record(service, file(excludedSubjectInvoiceStamp(original)))
    ).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
    })
    expect(written.header).toHaveLength(0)
    const read = file(excludedSubjectInvoicesStamp([original, substitute]))
    expect(await record(service, read)).toMatchObject({ exportId: 'export-new' })
    // The moves of the substitute itself (queued, sent, accepted) change no cell of the file and refuse nothing
    const moving = setup({
      documents: [
        original,
        live({ id: 'd0', replacesDocumentId: 'd1', status: FiscalDocumentStatus.QUEUED })
      ]
    })
    expect(await record(moving.service, read)).toMatchObject({ exportId: 'export-new' })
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
      purchaseItems: [{ purchaseId: 'p1', sourceSha256: sha('a'), included: true }]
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

  it('refuses the export of the annex of purchases when a receipt came into the month after the file was read', async () => {
    const read: FiscalAnnexResult = {
      id: 'purchases',
      filename: 'f',
      rows: 1,
      content: '',
      sourcesSha256: sha('s'),
      sourceDigests: [{ receiptId: 'r1', sha256: sha('a'), included: true, documentStamp: '-' }]
    }
    const ok = setup({ receipts: 1 })
    expect(await record(ok.service, read)).toEqual({ exportId: 'export-new', notices: {} })
    const late = setup({ receipts: 2 })
    await expect(record(late.service, read)).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
    })
    expect(late.written.header).toHaveLength(0)
  })

  it('rechecks every chunk of a month larger than one page, not only the first', async () => {
    const size = FiscalAnnexLimits.PAGE_SIZE
    const ids = Array.from({ length: size + 1 }, (_, index) => `p${index}`)
    const digests = ids.map(id => ({
      purchaseId: id,
      sha256: sha('a'),
      included: true,
      invoiceState: FiscalAnnexInvoiceStates.ACCEPTED,
      invoiceDocumentId: `d-${id}`,
      invoiceStamp: excludedSubjectInvoiceStamp(live({ id: `d-${id}`, purchaseId: id }))
    }))
    const read: FiscalAnnexResult = { ...file('-'), rows: ids.length, purchaseDigests: digests }
    // every invoice as read, in both chunks
    const documents = ids.map(id => live({ id: `d-${id}`, purchaseId: id }))
    expect((await record(setup({ total: ids.length, documents }).service, read))?.exportId).toBe(
      'export-new'
    )
    // the invoice of the very last record, alone in the second chunk, moved
    const moved = documents.map((document, index) =>
      index === size ? { ...document, status: FiscalDocumentStatus.QUEUED } : document
    )
    await expect(
      record(setup({ total: ids.length, documents: moved }).service, read)
    ).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
    })
  })

  it('refuses the export when a record of the file was voided after the file was read, and one that was voided before is fine', async () => {
    const stale = file(excludedSubjectInvoiceStamp(live()))
    const refused = setup({ documents: [live()], voided: [{ purchaseId: 'p1' }] })
    await expect(record(refused.service, stale)).rejects.toMatchObject({
      metadata: { reason: FiscalConflictReasons.ANNEX_SOURCE_CHANGED }
    })
    expect(refused.written.header).toHaveLength(0)
    // The file already left it out (`included` false) and the void is still there: nothing moved
    const out = file('-')
    const digests = out.purchaseDigests ?? []
    const read: FiscalAnnexResult = {
      ...out,
      purchaseDigests: digests.map(digest => ({
        ...digest,
        included: false,
        invoiceState: FiscalAnnexInvoiceStates.NONE,
        invoiceDocumentId: null
      }))
    }
    const kept = setup({ documents: [], voided: [{ purchaseId: 'p1' }] })
    const result = await record(kept.service, read)
    expect(result?.exportId).toBe('export-new')
    expect(kept.written.items).toMatchObject([{ purchaseId: 'p1', included: false }])
  })
})
