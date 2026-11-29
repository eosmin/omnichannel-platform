import {
  FiscalAnnexInvoiceStates,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  excludedSubjectInvoiceStamp
} from '@platform/core/domain'
import type { FiscalAnnexExcludedSubjectPurchase, FiscalAnnexExporter } from '@platform/fiscal/sdk'

import { FiscalAnnexService } from './fiscal-annex.service'
import { fiscalDocumentUuid } from './fiscal-rules'

const ORG = 'org-1'
const ANNEX = 'excluded'
const SELLER = 'SELLER-NAME-AND-NUMBER'

interface DocRow {
  id: string
  purchaseId: string
  status: string
  providerData: Record<string, unknown> | null
  voidClaimKey: string | null
  voidEventCode: string | null
  issuedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const record = (id: string) => ({
  id,
  purchasedOn: new Date('2026-11-05T00:00:00Z'),
  sellerDocumentType: '2',
  sellerEncrypted: new Uint8Array([1]),
  documentSeries: null,
  generationCode: null,
  amountCents: 1000,
  vatWithheldCents: 0,
  operationType: '1',
  expenseClass: '2',
  sector: '4',
  costType: '1'
})

function setup(documents: DocRow[], records = ['p1']) {
  const queries: { where: Record<string, unknown> }[] = []
  const seen: { purchases: readonly FiscalAnnexExcludedSubjectPurchase[] }[] = []
  const exporter: FiscalAnnexExporter = {
    ids: [ANNEX],
    build: () => null,
    excludedSubjectIds: [ANNEX],
    buildExcludedSubjectPurchases(id, period, purchases) {
      seen.push({ purchases })
      return { id, filename: 'f', rows: purchases.length, content: '' }
    },
    excludedSubjectInvoiceReference: (data, uuid) => ({
      seal: typeof data?.['receptionSeal'] === 'string' ? data['receptionSeal'] : null,
      generationCode: uuid.toUpperCase()
    })
  }
  const prisma = {
    client: {
      fiscalIssuer: { findUnique: () => Promise.resolve({ providerId: 'sv' }) },
      excludedSubjectPurchase: {
        count: () => Promise.resolve(records.length),
        findMany: () => Promise.resolve(records.map(record))
      },
      fiscalDocument: {
        findMany: (args: { where: Record<string, unknown> }) => {
          queries.push(args)
          return Promise.resolve(
            documents.filter(d => d.status !== (FiscalDocumentStatus.VOIDED as string))
          )
        }
      }
    }
  }
  const service = new FiscalAnnexService(
    prisma as never,
    {
      openRotating: () => ({ credentials: { documentNumber: '012345678', name: SELLER } })
    } as never,
    { setContext: () => undefined, error: () => undefined } as never,
    {
      inOrganizationOrRequest: async (_org: string, work: () => Promise<unknown>) => work()
    } as never,
    { find: () => ({ annexes: exporter }) } as never
  )
  return { service, queries, seen }
}

const doc = (extra: Partial<DocRow> = {}): DocRow => ({
  id: 'd1',
  purchaseId: 'p1',
  status: FiscalDocumentStatus.ACCEPTED,
  providerData: { receptionSeal: 'SEAL-1', signedDocument: SELLER },
  voidClaimKey: null,
  voidEventCode: null,
  issuedAt: new Date('2026-11-05T18:00:00Z'),
  createdAt: new Date('2026-11-05T17:00:00Z'),
  updatedAt: new Date('2026-11-05T18:05:00Z'),
  ...extra
})

const run = async (documents: DocRow[]) => {
  const { service, queries, seen } = setup(documents)
  const result = await service.build(ORG, ANNEX, { year: 2026, month: 11 })
  return { result, queries, purchase: seen[0]?.purchases[0] }
}

describe('the invoice 14 behind the annex of purchases from excluded subjects', () => {
  it('reads the live invoice of the organization by purchase and hands over only the seal and the stable code', async () => {
    const { purchase, queries } = await run([doc()])
    expect(queries[0]?.where).toEqual({
      organizationId: ORG,
      kind: FiscalDocumentKind.PURCHASE,
      purchaseId: { in: ['p1'] },
      status: { not: FiscalDocumentStatus.VOIDED }
    })
    expect(purchase?.invoice).toEqual({
      state: FiscalAnnexInvoiceStates.ACCEPTED,
      seal: 'SEAL-1',
      generationCode: fiscalDocumentUuid(ORG, 'd1').toUpperCase(),
      issuedAt: new Date('2026-11-05T18:00:00Z')
    })
    // the seller of the signed document travels nowhere in what the exporter gets, apart from the two cells of the record itself
    expect(JSON.stringify(purchase?.invoice)).not.toContain(SELLER)
  })

  it('falls back to the day it was made when the document has no issue instant', async () => {
    const { purchase } = await run([doc({ issuedAt: null })])
    expect(purchase?.invoice.issuedAt).toEqual(new Date('2026-11-05T17:00:00Z'))
  })

  it('is none without a live document (a voided one is not read) and pending for anything not final', async () => {
    expect((await run([])).purchase?.invoice.state).toBe(FiscalAnnexInvoiceStates.NONE)
    for (const extra of [
      { status: FiscalDocumentStatus.QUEUED },
      { status: FiscalDocumentStatus.SUBMITTED },
      { status: FiscalDocumentStatus.REJECTED },
      { status: FiscalDocumentStatus.DRAFT },
      { voidClaimKey: 'claim' },
      { voidEventCode: 'event' }
    ]) {
      const { purchase } = await run([doc(extra)])
      expect(purchase?.invoice).toEqual({
        state: FiscalAnnexInvoiceStates.PENDING,
        seal: null,
        generationCode: null,
        issuedAt: null
      })
    }
  })

  it('ties what the file was made from to the invoice: another document or seal is another digest', async () => {
    const digest = async (documents: DocRow[]) => (await run(documents)).result.sourcesSha256
    const base = await digest([doc()])
    expect(await digest([doc()])).toBe(base)
    expect(await digest([doc({ providerData: { receptionSeal: 'SEAL-2' } })])).not.toBe(base)
    expect(await digest([doc({ id: 'd2' })])).not.toBe(base)
    expect(await digest([doc({ issuedAt: new Date('2026-11-06T18:00:00Z') })])).not.toBe(base)
    expect(await digest([])).not.toBe(base)
    expect(await digest([doc({ status: FiscalDocumentStatus.QUEUED })])).not.toBe(base)
  })

  it('keeps for the constancia, record by record, the state of the invoice and a stamp of the live document (ids and digests only)', async () => {
    const accepted = (await run([doc()])).result.purchaseDigests
    expect(accepted).toEqual([
      {
        purchaseId: 'p1',
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
        included: true,
        invoiceState: FiscalAnnexInvoiceStates.ACCEPTED,
        invoiceDocumentId: 'd1',
        invoiceStamp: excludedSubjectInvoiceStamp(doc())
      }
    ])
    const none = (await run([])).result.purchaseDigests?.[0]
    expect(none).toMatchObject({
      invoiceState: FiscalAnnexInvoiceStates.NONE,
      invoiceDocumentId: null,
      invoiceStamp: '-'
    })
    const pending = (await run([doc({ voidClaimKey: 'claim' })])).result.purchaseDigests?.[0]
    expect(pending).toMatchObject({
      invoiceState: FiscalAnnexInvoiceStates.PENDING,
      invoiceDocumentId: 'd1'
    })
    // nothing of the seller or of the signed document is in what the constancia keeps
    expect(JSON.stringify(accepted)).not.toContain(SELLER)
  })

  it('moves the stamp with every change of the live invoice, so the export sees it under its lock', () => {
    const base = excludedSubjectInvoiceStamp(doc())
    expect(excludedSubjectInvoiceStamp(doc())).toBe(base)
    for (const extra of [
      { id: 'd2' },
      { status: FiscalDocumentStatus.QUEUED },
      { voidClaimKey: 'claim' },
      { voidEventCode: 'event' },
      { issuedAt: new Date('2026-11-06T00:00:00Z') },
      { issuedAt: null }
    ]) {
      expect(excludedSubjectInvoiceStamp(doc(extra))).not.toBe(base)
    }
    // a write that changes none of what the file declares (a re-seal, a queue attempt) is not a change
    expect(excludedSubjectInvoiceStamp(doc({ updatedAt: new Date('2026-12-01T00:00:00Z') }))).toBe(
      base
    )
  })
})
