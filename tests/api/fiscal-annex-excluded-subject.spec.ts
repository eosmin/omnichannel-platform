import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions } from '@platform/core/auth'
import { CredentialCipher } from '@platform/core/crypto'
import type { OwnerClient } from '@platform/core/database-testing'
import {
  FiscalAnnexHeaders,
  FiscalAnnexLimits,
  FiscalAnnexNotices,
  FiscalAnnexRefusals,
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn
} from '@platform/core/domain'
import { FiscalProviderRegistry, fiscalDocumentUuid } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'
import { SvAnnexErrors, SvAnnexIds, svAnnexes } from '@platform/fiscal/sv'

import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { withoutRandomValues } from '../helpers/leaks'
import { unopenableSealed } from '../helpers/sealed-fixture'
import { eraseSellerByHand } from '../helpers/seller-erase'

const OK = 200
const CREATED = 201
const BAD_REQUEST = 400
const FORBIDDEN = 403
const CONFLICT = 409

interface ErrorBody {
  error: {
    code: string
    metadata?: { reason?: string; code?: string; count?: number; ids?: string[] }
  }
}

const ANNEX = SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES
const ISSUER = {
  providerId: SIMULATOR_PROVIDER_ID,
  legalName: 'Annex 5 Issuer',
  taxId: 'ISSUER-TAX-ID',
  address: { line1: 'Calle 1', city: 'Ciudad' },
  environment: FiscalEnvironment.SANDBOX,
  issueOn: FiscalIssueOn.DELIVERED,
  credentials: { signingKey: 'not-a-real-signing-key-1234567890' }
}
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const NAME_A = 'Maria Vendedora Perez'
const NUMBER_A = '012345678'
const NAME_B = 'Jose Vendedor Rivas'
const NUMBER_B = '087654321'
const SEAL = '2026A1B2C3D4E5F60718293A4B5C6D7E8F901234'

// The annex 5 of the monthly return (D20b-2) made from the record of the purchases from excluded subjects: the real exporter of El Salvador
// behind the simulator, so the route, the permissions, the sealed seller and the audit are the production ones. The columns are pinned by
// `libs/fiscal/sv/src/sv-annexes-excluded-subject.spec.ts`.
describe('The annex of purchases from excluded subjects (D20b-2)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext

  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + 1
  const first = `${year}-${String(month).padStart(2, '0')}-01`
  // The month `back` months before the current one: each test that leaves a month refused uses its own, so none depends on another
  const monthBack = (back: number): { year: number; month: number; day: string } => {
    const index = year * 12 + (month - 1) - back
    const y = Math.floor(index / 12)
    const m = (index % 12) + 1
    return { year: y, month: m, day: `${y}-${String(m).padStart(2, '0')}-10` }
  }
  const monthUrl = (back: number): string => {
    const target = monthBack(back)
    return annexUrl(`?year=${target.year}&month=${target.month}`)
  }
  const annexUrl = (query = `?year=${year}&month=${month}`) =>
    `${ApiRoutes.fiscal.annex(ANNEX)}${query}`

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    const registry = app.get(FiscalProviderRegistry)
    const real = registry.find.bind(registry)
    jest.spyOn(registry, 'find').mockImplementation(id => {
      const provider = real(id)
      return provider === undefined || provider.id !== SIMULATOR_PROVIDER_ID
        ? provider
        : (Object.create(provider, { annexes: { value: svAnnexes } }) as typeof provider)
    })
    for (const [admin, store] of [
      [ctx.adminA, ctx.storeA],
      [ctx.adminB, ctx.storeB]
    ] as const) {
      expect((await api(app, admin, store).put(ApiRoutes.fiscal.issuer).send(ISSUER)).status).toBe(
        OK
      )
    }
  })
  afterAll(async () => {
    jest.restoreAllMocks()
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const record = async (
    who: 'A' | 'B',
    extra: Record<string, unknown> = {},
    seller = who === 'A'
      ? { documentType: '2', documentNumber: NUMBER_A, name: NAME_A }
      : { documentType: '2', documentNumber: NUMBER_B, name: NAME_B }
  ): Promise<string> => {
    const made = await (
      who === 'A' ? api(app, ctx.adminA, ctx.storeA) : api(app, ctx.adminB, ctx.storeB)
    )
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: first,
        seller,
        documentSeries: SEAL,
        generationCode: randomUUID(),
        ...CLASSIFICATION,
        lines: [{ description: 'transport', kind: 'service', amountCents: 20_000 }],
        ...extra
      })
    expect(made.status).toBe(CREATED)
    return (made.body as { id: string }).id
  }

  async function reader(name: string, organization: 'A' | 'B' = 'A') {
    const permissions = [
      Permissions.FISCAL_VIEW,
      Permissions.FINANCE_VIEW,
      Permissions.FINANCE_EXPORT
    ]
    const org = organization === 'A' ? ctx.orgA : ctx.orgB
    const stores = organization === 'A' ? [ctx.storeA, ctx.storeA2] : [ctx.storeB]
    let head: Awaited<ReturnType<typeof actorWithPermissions>> | undefined
    // One after the other: the same person is created for each store, and two at once would race on the user
    for (const store of stores) {
      const actor = await actorWithPermissions(owner, app, {
        prefix,
        name,
        organizationId: org.id,
        storeId: store.id,
        permissions
      })
      head ??= actor
    }
    if (head === undefined) throw new Error('no store')
    return { actor: head, store: stores[0] ?? ctx.storeA }
  }

  const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error

  it('makes the file of the organization alone, opens the seller into the two cells that carry it and answers a file no cache keeps', async () => {
    const mine = await record('A')
    await record('B')
    const { actor } = await reader('annex5-reader')
    // The store of the header is the second store of the organization: the file is still the organization's
    const asked = await api(app, actor, ctx.storeA2).get(annexUrl())
    expect(asked.status).toBe(OK)
    expect(asked.headers['content-type']).toContain('text/csv')
    expect(asked.headers['cache-control']).toContain('no-store')
    expect(asked.headers['content-disposition']).toContain(`filename="f07-${ANNEX}-`)
    const rows = asked.text.split('\r\n').filter(line => line !== '')
    expect(rows).toHaveLength(1)
    const cells = rows[0]?.split(';') ?? []
    expect(cells).toHaveLength(13)
    expect(cells.slice(0, 3)).toEqual(['2', NUMBER_A, NAME_A])
    expect(cells[3]).toBe(`01/${String(month).padStart(2, '0')}/${year}`)
    expect(cells[4]).toBe(SEAL)
    expect(cells[6]).toBe('200.00')
    expect(cells[7]).toBe('0.00')
    expect(cells[12]).toBe('5')
    // Nothing of the other organization is in it
    expect(asked.text).not.toContain(NAME_B)
    expect(asked.text).not.toContain(NUMBER_B)
    expect(mine).toBeTruthy()
    // The same month asked by B's reader gives B's purchases alone
    const other = await reader('annex5-reader-b', 'B')
    const fromB = await api(app, other.actor, other.store).get(annexUrl())
    expect(fromB.status).toBe(OK)
    expect(fromB.text).toContain(NAME_B)
    expect(fromB.text).not.toContain(NAME_A)
  })

  it('audits the annex, the month, the count and the digests, never a row or the seller', async () => {
    const { actor } = await reader('annex5-audited')
    const asked = await api(app, actor, ctx.storeA).get(annexUrl())
    expect(asked.status).toBe(OK)
    const [entry] = await waitForAuditEntries(owner, {
      action: AuditAction.FISCAL_ANNEX_EXPORTED,
      userId: actor.id
    })
    expect(entry?.organizationId).toBe(ctx.orgA.id)
    // What the row keeps: the annex, the month, the count, the digests, the constancia and, when the month was exported before in this suite, the
    // notices (counts only). Anything else, a row or the seller among it, fails the second check
    expect(entry?.metadata).toEqual(
      expect.objectContaining({
        annex: ANNEX,
        year,
        month,
        rows: expect.any(Number) as number,
        contentSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
        sourcesSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
        exportId: expect.any(String) as string
      })
    )
    const metadata = entry?.metadata as Record<string, unknown>
    const allowed = new Set([
      'annex',
      'year',
      'month',
      'rows',
      'contentSha256',
      'sourcesSha256',
      'exportId',
      'notices'
    ])
    expect(Object.keys(metadata).filter(key => !allowed.has(key))).toEqual([])
    for (const count of Object.values((metadata['notices'] ?? {}) as Record<string, unknown>)) {
      expect(typeof count).toBe('number')
    }
    const text = JSON.stringify(entry)
    for (const secret of [NAME_A, NUMBER_A, NAME_B, NUMBER_B]) expect(text).not.toContain(secret)
    // The constancia of the export is written (D20b-3) and the audit row names it
    const exportId = (entry?.metadata as { exportId: string }).exportId
    expect(
      await owner.fiscalAnnexExport.count({
        where: { id: exportId, organizationId: ctx.orgA.id, annexId: ANNEX }
      })
    ).toBe(1)
  })

  it('counts the purchases that have no seal and no code yet in the notices and leaves those cells empty', async () => {
    await record('A', { documentSeries: undefined, generationCode: undefined })
    const { actor } = await reader('annex5-notices')
    const asked = await api(app, actor, ctx.storeA).get(annexUrl())
    expect(asked.status).toBe(OK)
    // The month was exported before by other tests of this suite, so the constancia adds its own notices (re_export, added_since_export): this
    // test is about the one that names the purchases with no document
    expect(String(asked.headers[FiscalAnnexHeaders.NOTICES.toLowerCase()]).split(',')).toContain(
      `${FiscalAnnexNotices.EXCLUDED_SUBJECT_WITHOUT_DOCUMENT}=1`
    )
    const withoutDocument = asked.text
      .split('\r\n')
      .map(line => line.split(';'))
      .filter(cells => cells.length === 13 && cells[4] === '' && cells[5] === '')
    expect(withoutDocument).toHaveLength(1)
  })

  describe('takes the seal and the code from the invoice 14 of the record (D20c-2)', () => {
    let nextSequence = 0
    const seal = '2027ZZ99YY88XX77WW66VV55UU44TT33SS22RR11'
    const invoiceOf = (
      organizationId: string,
      storeId: string,
      purchaseId: string,
      extra: Record<string, unknown> = {}
    ) =>
      owner.fiscalDocument.create({
        data: {
          organizationId,
          storeId,
          orderId: null,
          purchaseId,
          kind: FiscalDocumentKind.PURCHASE,
          sequenceNumber: 2_000_000 + (nextSequence += 1),
          documentType: '14',
          status: FiscalDocumentStatus.ACCEPTED,
          providerId: SIMULATOR_PROVIDER_ID,
          environment: 'sandbox',
          providerData: { receptionSeal: seal, signedDocument: 'not-for-the-file' },
          issuerSnapshot: {},
          linesSnapshot: { lines: [] },
          receiverEncrypted: unopenableSealed('fixture'),
          totalCents: 20_000,
          taxCents: 0,
          ...extra
        }
      })
    const rowsOf = (text: string): string[][] =>
      text
        .split('\r\n')
        .map(line => line.split(';'))
        .filter(cells => cells.length === 13)

    it('writes E and F from the accepted invoice, leaves a pending or voided one to the notices, and ignores the one of another organization', async () => {
      const day = monthBack(6).day
      const accepted = await record('A', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const pending = await record('A', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const voided = await record('A', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const foreign = await record('B', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const doc = await invoiceOf(ctx.orgA.id, ctx.storeA.id, accepted)
      await invoiceOf(ctx.orgA.id, ctx.storeA.id, pending, { status: FiscalDocumentStatus.QUEUED })
      await invoiceOf(ctx.orgA.id, ctx.storeA.id, voided, {
        status: FiscalDocumentStatus.VOIDED,
        voidedAt: new Date(),
        voidReason: 'fixture'
      })
      // The same record id is never shared across organizations, but a document of B must not reach A's file either way
      await invoiceOf(ctx.orgB.id, ctx.storeB.id, foreign)
      const { actor } = await reader('annex5-invoice')
      const asked = await api(app, actor, ctx.storeA).get(monthUrl(6))
      expect(asked.status).toBe(OK)
      const rows = rowsOf(asked.text)
      expect(rows).toHaveLength(3)
      const withSeal = rows.filter(cells => cells[4] === seal)
      expect(withSeal).toHaveLength(1)
      expect(withSeal[0]?.[5]).toBe(
        fiscalDocumentUuid(ctx.orgA.id, doc.id).replaceAll('-', '').toUpperCase()
      )
      expect(rows.filter(cells => cells[4] === '' && cells[5] === '')).toHaveLength(2)
      expect(asked.headers[FiscalAnnexHeaders.NOTICES.toLowerCase()]).toContain(
        `${FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_PENDING}=1`
      )
      expect(asked.headers[FiscalAnnexHeaders.NOTICES.toLowerCase()]).toContain(
        `${FiscalAnnexNotices.EXCLUDED_SUBJECT_WITHOUT_DOCUMENT}=1`
      )
      expect(asked.text).not.toContain('not-for-the-file')
    })

    it('declares the seal and the code of the ORIGINAL while its substitute made first stands beside it, whatever the order, and counts the record apart', async () => {
      const day = monthBack(5).day
      const replaced = await record('A', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const original = await invoiceOf(ctx.orgA.id, ctx.storeA.id, replaced)
      // A substitute made first, with a seal of its own and an id that sorts BEFORE the original's, so the order of the rows decides nothing
      await invoiceOf(ctx.orgA.id, ctx.storeA.id, replaced, {
        id: '00000000-0000-4000-8000-000000000001',
        replacesDocumentId: original.id,
        providerData: {
          receptionSeal: 'SUBSTITUTE-SEAL-0000000000000000000000',
          signedDocument: 'x'
        }
      })
      const { actor } = await reader('annex5-substitute')
      const asked = await api(app, actor, ctx.storeA).get(monthUrl(5))
      expect(asked.status).toBe(OK)
      const mine = rowsOf(asked.text).filter(cells => cells[4] === seal)
      expect(mine).toHaveLength(1)
      expect(mine[0]?.[5]).toBe(
        fiscalDocumentUuid(ctx.orgA.id, original.id).replaceAll('-', '').toUpperCase()
      )
      expect(asked.text).not.toContain('SUBSTITUTE-SEAL')
      expect(asked.headers[FiscalAnnexHeaders.NOTICES.toLowerCase()]).toContain(
        `${FiscalAnnexNotices.EXCLUDED_SUBJECT_INVOICE_REPLACEMENT_PENDING}=1`
      )
    })
  })

  describe('refuses a month it cannot write without guessing, by count and ids and never by the seller', () => {
    it('a VAT withheld that is not 13 % of the amount', async () => {
      const bad = await record('A', { vatWithheldCents: 7, purchasedOn: monthBack(3).day })
      const { actor } = await reader('annex5-vat')
      const refused = await api(app, actor, ctx.storeA).get(monthUrl(3))
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata).toMatchObject({
        reason: FiscalConflictReasons.ANNEX_REFUSED,
        code: SvAnnexErrors.EXCLUDED_AMOUNTS,
        count: 1,
        ids: [bad]
      })
      for (const secret of [NAME_A, NUMBER_A])
        expect(JSON.stringify(refused.body)).not.toContain(secret)
    })

    it('a sealed seller that no key opens', async () => {
      const period = monthBack(1)
      const day = period.day
      const lost = await record('A', { purchasedOn: day })
      const cipher = app.get(CredentialCipher)
      const real = cipher.openRotating.bind(cipher)
      const spy = jest.spyOn(cipher, 'openRotating').mockImplementation(sealed => {
        const opened = real(sealed)
        if (opened.credentials['documentNumber'] === NUMBER_A) throw new Error('no key')
        return opened
      })
      try {
        const { actor } = await reader('annex5-sealed')
        const refused = await api(app, actor, ctx.storeA).get(monthUrl(1))
        expect(refused.status).toBe(CONFLICT)
        expect(errorOf(refused).metadata).toMatchObject({
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code: FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_UNREADABLE,
          ids: [lost]
        })
        for (const secret of [NAME_A, NUMBER_A, 'no key']) {
          expect(JSON.stringify(refused.body)).not.toContain(secret)
        }
      } finally {
        spy.mockRestore()
      }
    })

    it('a seller erased after its retention: the month is refused as unreadable, and the empty seal is never opened', async () => {
      const erased = await record('A', { purchasedOn: monthBack(11).day })
      await eraseSellerByHand(erased)
      const cipher = app.get(CredentialCipher)
      const opened = jest.spyOn(cipher, 'openRotating')
      try {
        const { actor } = await reader('annex5-erased')
        const refused = await api(app, actor, ctx.storeA).get(monthUrl(11))
        expect(refused.status).toBe(CONFLICT)
        expect(errorOf(refused).metadata).toMatchObject({
          reason: FiscalConflictReasons.ANNEX_REFUSED,
          code: FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_UNREADABLE,
          ids: [erased]
        })
        // An empty seal is not a damaged one: it is told as unreadable with no try and no error in the log
        expect(opened).not.toHaveBeenCalled()
      } finally {
        opened.mockRestore()
      }
    })

    it('leaves no audit row of an export that was refused', async () => {
      await record('A', { vatWithheldCents: 7, purchasedOn: monthBack(4).day })
      const { actor } = await reader('annex5-refused-audit')
      const asked = await api(app, actor, ctx.storeA).get(monthUrl(4))
      expect(asked.status).toBe(CONFLICT)
      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.FISCAL_ANNEX_EXPORTED, userId: actor.id }
        })
      ).toBe(0)
    })
  })

  it('refuses a month with more purchases than one file holds before it opens a single seller, over pages too', async () => {
    const target = monthBack(2)
    await record('A', { purchasedOn: target.day })
    await record('A', { purchasedOn: target.day })
    const cipher = app.get(CredentialCipher)
    const opened = jest.spyOn(cipher, 'openRotating')
    // One purchase to a page and one to a file: the first page fits the cap, the second does not, and the first must not have been opened
    const limits: { MAX_DOCUMENTS: number; PAGE_SIZE: number } = FiscalAnnexLimits
    const cap = jest.replaceProperty(limits, 'MAX_DOCUMENTS', 1)
    const page = jest.replaceProperty(limits, 'PAGE_SIZE', 1)
    try {
      const { actor } = await reader('annex5-cap')
      const refused = await api(app, actor, ctx.storeA).get(monthUrl(2))
      expect(refused.status).toBe(BAD_REQUEST)
      expect(opened).not.toHaveBeenCalled()
    } finally {
      page.restore()
      cap.restore()
      opened.mockRestore()
    }
  })

  it('asks for the fiscal documents and the two financial permissions, and for every store', async () => {
    const lacking = [
      [Permissions.FINANCE_VIEW, Permissions.FINANCE_EXPORT],
      [Permissions.FISCAL_VIEW, Permissions.FINANCE_EXPORT],
      [Permissions.FISCAL_VIEW, Permissions.FINANCE_VIEW]
    ] as const
    for (const [index, permissions] of lacking.entries()) {
      const actor = await actorWithPermissions(owner, app, {
        prefix,
        name: `annex5-lacking-${index}`,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        permissions
      })
      expect((await api(app, actor, ctx.storeA).get(annexUrl())).status).toBe(FORBIDDEN)
    }
    const oneStore = await actorWithPermissions(owner, app, {
      prefix,
      name: 'annex5-one-store',
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FISCAL_VIEW, Permissions.FINANCE_VIEW, Permissions.FINANCE_EXPORT]
    })
    expect((await api(app, oneStore, ctx.storeA).get(annexUrl())).status).toBe(FORBIDDEN)
  })

  it('answers 400 to a month that is not one or that has not started', async () => {
    const { actor } = await reader('annex5-months')
    const as = () => api(app, actor, ctx.storeA)
    expect((await as().get(annexUrl('?year=2026&month=13'))).status).toBe(BAD_REQUEST)
    expect((await as().get(annexUrl(`?year=${year + 1}&month=6`))).status).toBe(BAD_REQUEST)
  })

  describe('keeps a constancia of what each export held (D20b-3)', () => {
    let nextSequence = 0
    const invoiceOf = (purchaseId: string, extra: Record<string, unknown> = {}) =>
      owner.fiscalDocument.create({
        data: {
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          orderId: null,
          purchaseId,
          kind: FiscalDocumentKind.PURCHASE,
          sequenceNumber: 3_000_000 + (nextSequence += 1),
          documentType: '14',
          status: FiscalDocumentStatus.ACCEPTED,
          providerId: SIMULATOR_PROVIDER_ID,
          environment: 'sandbox',
          providerData: { receptionSeal: SEAL, signedDocument: 'not-for-the-constancia' },
          issuerSnapshot: {},
          linesSnapshot: { lines: [] },
          receiverEncrypted: unopenableSealed('fixture'),
          totalCents: 20_000,
          taxCents: 0,
          ...extra
        }
      })
    const exportsOf = (back: number) =>
      owner.fiscalAnnexExport.findMany({
        where: {
          organizationId: ctx.orgA.id,
          annexId: ANNEX,
          year: monthBack(back).year,
          month: monthBack(back).month
        },
        orderBy: [{ exportedAt: 'asc' }, { id: 'asc' }],
        include: { purchaseItems: true }
      })
    const notices = (response: { headers: Record<string, string | undefined> }): string =>
      response.headers[FiscalAnnexHeaders.NOTICES.toLowerCase()] ?? ''

    it('writes the header and one item per record, ids and digests only, and does not grow on an export of the same month', async () => {
      const day = monthBack(7).day
      const one = await record('A', { purchasedOn: day })
      const two = await record('A', { purchasedOn: day })
      const { actor } = await reader('annex5-constancia')
      const first = await api(app, actor, ctx.storeA).get(monthUrl(7))
      expect(first.status).toBe(OK)
      expect(notices(first)).not.toContain(FiscalAnnexNotices.RE_EXPORT)
      const [written] = await exportsOf(7)
      expect(written).toMatchObject({ annexId: ANNEX, rowCount: 2, exportedBy: actor.id })
      expect(written?.purchaseItems.map(item => item.purchaseId).sort()).toEqual([one, two].sort())
      for (const item of written?.purchaseItems ?? []) {
        expect(item).toMatchObject({
          included: true,
          invoiceState: 'none',
          invoiceDocumentId: null
        })
        expect(item.sourceSha256).toMatch(/^[0-9a-f]{64}$/u)
      }
      // Nothing of the seller or of a figure is in what the constancia keeps: it holds these keys and no other, and none of the figure,
      // the name or the number is anywhere outside its random ids, digests and instants (which can spell a figure by chance)
      expect(Object.keys(written ?? {}).sort()).toEqual([
        'annexId',
        'contentSha256',
        'exportedAt',
        'exportedBy',
        'id',
        'month',
        'organizationId',
        'purchaseItems',
        'rowCount',
        'sourcesSha256',
        'year'
      ])
      for (const item of written?.purchaseItems ?? []) {
        expect(Object.keys(item).sort()).toEqual([
          'exportId',
          'id',
          'included',
          'invoiceDocumentId',
          'invoiceState',
          'organizationId',
          'purchaseId',
          'sourceSha256'
        ])
      }
      const kept = withoutRandomValues(JSON.stringify(written))
      for (const secret of [NAME_A, NUMBER_A, '20000', '200.00']) {
        expect(kept).not.toContain(secret)
      }
      const again = await api(app, actor, ctx.storeA).get(monthUrl(7))
      expect(again.status).toBe(OK)
      expect(notices(again)).toContain(`${FiscalAnnexNotices.RE_EXPORT}=1`)
      expect(notices(again)).not.toContain(FiscalAnnexNotices.CHANGED_SINCE_EXPORT)
      expect(await exportsOf(7)).toHaveLength(1)
    })

    it('says a record changed when its invoice 14 was accepted after the export, and keeps both constancias', async () => {
      const day = monthBack(8).day
      const purchase = await record('A', {
        purchasedOn: day,
        documentSeries: undefined,
        generationCode: undefined
      })
      const { actor } = await reader('annex5-invoice-moved')
      expect((await api(app, actor, ctx.storeA).get(monthUrl(8))).status).toBe(OK)
      const invoice = await invoiceOf(purchase)
      const again = await api(app, actor, ctx.storeA).get(monthUrl(8))
      expect(again.status).toBe(OK)
      expect(notices(again)).toContain(`${FiscalAnnexNotices.CHANGED_SINCE_EXPORT}=1`)
      const [before, after] = await exportsOf(8)
      expect(before?.purchaseItems[0]?.invoiceState).toBe('none')
      expect(after?.purchaseItems[0]).toMatchObject({
        invoiceState: 'accepted',
        invoiceDocumentId: invoice.id
      })
      expect(before?.purchaseItems[0]?.sourceSha256).not.toBe(after?.purchaseItems[0]?.sourceSha256)
      // An invoice held by an invalidation is pending, and the next export says it moved again
      await owner.fiscalDocument.update({
        where: { id: invoice.id },
        data: { voidClaimKey: 'claim-1', voidClaimUntil: new Date(Date.now() + 60_000) }
      })
      const held = await api(app, actor, ctx.storeA).get(monthUrl(8))
      expect(notices(held)).toContain(`${FiscalAnnexNotices.CHANGED_SINCE_EXPORT}=1`)
      expect((await exportsOf(8))[2]?.purchaseItems[0]).toMatchObject({
        invoiceState: 'pending',
        invoiceDocumentId: invoice.id
      })
    })

    it('says a record came in after the export, and the audit row names the constancia of each export', async () => {
      const day = monthBack(9).day
      await record('A', { purchasedOn: day })
      const { actor } = await reader('annex5-record-added')
      expect((await api(app, actor, ctx.storeA).get(monthUrl(9))).status).toBe(OK)
      await record('A', { purchasedOn: day })
      const again = await api(app, actor, ctx.storeA).get(monthUrl(9))
      expect(notices(again)).toContain(`${FiscalAnnexNotices.ADDED_SINCE_EXPORT}=1`)
      const written = await exportsOf(9)
      expect(written.map(item => item.rowCount)).toEqual([1, 2])
      // The audit row is written after the answer: wait for the one of each export of this person
      const entries = await waitForAuditEntries(
        owner,
        { action: AuditAction.FISCAL_ANNEX_EXPORTED, userId: actor.id },
        2
      )
      const named = entries
        .map(entry => (entry.metadata as { exportId?: string } | null)?.exportId)
        .filter(id => id !== undefined)
      for (const item of written) expect(named).toContain(item.id)
    })

    it('is append-only for the owner of the table too, and another organization never reads it', async () => {
      const day = monthBack(10).day
      await record('A', { purchasedOn: day })
      const { actor } = await reader('annex5-append-only')
      expect((await api(app, actor, ctx.storeA).get(monthUrl(10))).status).toBe(OK)
      const [written] = await exportsOf(10)
      const item = written?.purchaseItems[0]
      expect(item).toBeDefined()
      await expect(
        owner.fiscalAnnexExportPurchaseItem.update({
          where: { id: item?.id ?? '' },
          data: { included: false }
        })
      ).rejects.toThrow(/FISCAL_ANNEX_EXPORT_IMMUTABLE/u)
      await expect(
        owner.fiscalAnnexExportPurchaseItem.delete({ where: { id: item?.id ?? '' } })
      ).rejects.toThrow(/FISCAL_ANNEX_EXPORT_IMMUTABLE/u)
      expect(
        await owner.fiscalAnnexExportPurchaseItem.count({
          where: { organizationId: ctx.orgB.id, exportId: written?.id }
        })
      ).toBe(0)
    })
  })
})
