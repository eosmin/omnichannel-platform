import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions, RoleNames } from '@platform/core/auth'
import { connectionUrls, ensureMembership, type OwnerClient } from '@platform/core/database-testing'
import {
  ExcludedSubjectConflicts,
  ExcludedSubjectVoidReasons,
  FiscalAnnexHeaders,
  FiscalAnnexLocks,
  FiscalAnnexNotices,
  FiscalConflictReasons,
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn,
  PurchaseRectificationReasons
} from '@platform/core/domain'
import { FiscalDocumentsService, FiscalProviderRegistry } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'
import { SvAnnexIds, svAnnexes } from '@platform/fiscal/sv'

import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { createActor, seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { type Actor, api } from '../helpers/http'
import { unopenableSealed } from '../helpers/sealed-fixture'

const OK = 200
const CREATED = 201
const BAD_REQUEST = 400
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409

interface ErrorBody {
  error: { code: string; metadata?: { reason?: string; conflict?: string; months?: string[] } }
}
interface DocumentBody {
  data: { id: string; status: string }
}
interface RecordBody {
  id: string
  void: { reason: string; voidedAt: string } | null
}

const ANNEX = SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES
const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const SECRET = 'not-a-real-signing-key-1234567890'
const SEAL = '2026A1B2C3D4E5F60718293A4B5C6D7E8F901234'
const ISSUE = {
  address: { department: '06', municipality: '14', complement: 'Calle Privada 77' },
  paymentMethod: 'CASH'
}
const RECTIFICATION = { reason: PurchaseRectificationReasons.DATA_ENTRY_ERROR }

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

// The void of a record of a purchase from an excluded subject (D20b-3): final, with a reason of a closed list, refused while the record has an
// invoice 14 that is not voided, refused without a rectification once an exported annex 5 held it, and never racing with the issue of the invoice.
// The real exporter of El Salvador behind the simulator, so the annex, its constancia and the audit are the production ones.
describe('Voiding a record of a purchase from an excluded subject (D20b-3)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService
  // Manages the fiscal documents and the purchases in every store of A: the one who may rectify
  let rectifier: Actor
  // Manages the purchases in A but holds no fiscal permission
  let noFiscal: Actor
  // Manages the fiscal documents in A but holds no permission over the purchases
  let noPurchases: Actor
  let nextSequence = 0

  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + 1
  const monthBack = (back: number): { year: number; month: number; day: string; key: string } => {
    const index = year * 12 + (month - 1) - back
    const y = Math.floor(index / 12)
    const m = (index % 12) + 1
    const mm = String(m).padStart(2, '0')
    return { year: y, month: m, day: `${y}-${mm}-10`, key: `${y}-${mm}` }
  }
  const annexUrl = (back: number): string =>
    `${ApiRoutes.fiscal.annex(ANNEX)}?year=${monthBack(back).year}&month=${monthBack(back).month}`

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
    const registry = app.get(FiscalProviderRegistry)
    const real = registry.find.bind(registry)
    const annexes = Object.create(svAnnexes, {
      excludedSubjectInvoiceReference: {
        // The simulator's accepted document carries no seal of reception of the authority: the reference takes one from the fixture
        value: (_data: unknown, uuid: string) => ({
          seal: SEAL,
          generationCode: uuid.toUpperCase()
        })
      }
    }) as object
    jest.spyOn(registry, 'find').mockImplementation(id => {
      const provider = real(id)
      return provider === undefined || provider.id !== SIMULATOR_PROVIDER_ID
        ? provider
        : (Object.create(provider, { annexes: { value: annexes } }) as typeof provider)
    })
    for (const [admin, store] of [
      [ctx.adminA, ctx.storeA],
      [ctx.adminB, ctx.storeB]
    ] as const) {
      const issuer = await api(app, admin, store)
        .put(ApiRoutes.fiscal.issuer)
        .send({
          providerId: SIMULATOR_PROVIDER_ID,
          legalName: 'Void Issuer',
          taxId: 'ISSUER-TAX-ID',
          address: { line1: 'Calle 1', city: 'Ciudad' },
          environment: FiscalEnvironment.SANDBOX,
          issueOn: FiscalIssueOn.DELIVERED,
          credentials: { signingKey: SECRET }
        })
      expect(issuer.status).toBe(OK)
    }
    rectifier = await createActor(owner, app, {
      prefix,
      name: `rect${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    await ensureMembership(owner, {
      userId: rectifier.id,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA2.id,
      roleId: ctx.roleIds[RoleNames.ADMIN]
    })
    noFiscal = await actorWithPermissions(owner, app, {
      prefix,
      name: `nofiscal${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FINANCE_MANAGE_PURCHASES]
    })
    noPurchases = await actorWithPermissions(owner, app, {
      prefix,
      name: `nopurchases${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FISCAL_VIEW, Permissions.FISCAL_MANAGE]
    })
  })
  afterAll(async () => {
    jest.restoreAllMocks()
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error
  const asAdminA = () => api(app, ctx.adminA, ctx.storeA)

  async function record(extra: Record<string, unknown> = {}, who = ctx.adminA): Promise<string> {
    const made = await api(app, who, who === ctx.adminA ? ctx.storeA : ctx.storeB)
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }],
        ...extra
      })
    expect(made.status).toBe(CREATED)
    return (made.body as { id: string }).id
  }
  const voidIt = (
    who: Actor,
    store: TestContext['storeA'],
    id: string,
    body: object = { reason: ExcludedSubjectVoidReasons.CORRECTION }
  ) => api(app, who, store).post(ApiRoutes.excludedSubjectPurchases.void(id)).send(body)
  const issue = (who: Actor, id: string) =>
    api(app, who, ctx.storeA).post(ApiRoutes.excludedSubjectPurchases.invoice(id)).send(ISSUE)
  const invoiceOf = (purchaseId: string, extra: Record<string, unknown> = {}) =>
    owner.fiscalDocument.create({
      data: {
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        orderId: null,
        purchaseId,
        kind: FiscalDocumentKind.PURCHASE,
        sequenceNumber: 4_000_000 + (nextSequence += 1),
        documentType: '14',
        status: FiscalDocumentStatus.ACCEPTED,
        providerId: SIMULATOR_PROVIDER_ID,
        environment: 'sandbox',
        providerData: { receptionSeal: 'SEAL' },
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
  const rowsOf = (text: string): string[][] =>
    text
      .split('\r\n')
      .map(line => line.split(';'))
      .filter(cells => cells.length === 13)

  describe('the void', () => {
    it('voids a record for good, shows it in the answer and the list, audits it with ids and codes only, and a second void is refused', async () => {
      const id = await record()
      const done = await voidIt(ctx.adminA, ctx.storeA, id, {
        reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR
      })
      expect(done.status).toBe(OK)
      const body = done.body as RecordBody
      expect(body.id).toBe(id)
      expect(body.void).toMatchObject({ reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR })
      // The seller stays masked in the answer
      expect(JSON.stringify(done.body)).not.toContain(SELLER.documentNumber)
      const listed = await asAdminA().get(ApiRoutes.excludedSubjectPurchases.list)
      const found = (listed.body as { data: RecordBody[] }).data.find(item => item.id === id)
      expect(found?.void?.reason).toBe(ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.EXCLUDED_SUBJECT_PURCHASE_VOIDED,
        resourceId: id
      })
      expect(entry?.metadata).toEqual({ reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR })
      const trail = JSON.stringify(entry)
      for (const secret of [SELLER.name, SELLER.documentNumber]) {
        expect(trail).not.toContain(secret)
      }
      // The same void again (a lost answer) is the same void, answered and not audited twice; another reason is refused
      const replay = await voidIt(ctx.adminA, ctx.storeA, id, {
        reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR
      })
      expect(replay.status).toBe(OK)
      expect((replay.body as RecordBody).void?.voidedAt).toBe(body.void?.voidedAt)
      // The answer of the replay opens no more of the seller than the normal read of the record: the same mask, nothing else
      const read = await asAdminA().get(ApiRoutes.excludedSubjectPurchases.byId(id))
      expect(read.status).toBe(OK)
      expect(replay.body).toEqual(read.body)
      const again = await voidIt(ctx.adminA, ctx.storeA, id)
      expect(again.status).toBe(CONFLICT)
      expect(errorOf(again).metadata?.conflict).toBe(ExcludedSubjectConflicts.RECORD_VOIDED)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(1)
    })

    it('answers the same voided record to the capture that repeats its key: a record is captured again with a new key', async () => {
      const key = `k${randomUUID().replaceAll('-', '')}`
      const body = {
        idempotencyKey: key,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
      }
      const first = await asAdminA().post(ApiRoutes.excludedSubjectPurchases.create).send(body)
      const id = (first.body as RecordBody).id
      expect((await voidIt(ctx.adminA, ctx.storeA, id)).status).toBe(OK)
      const replay = await asAdminA().post(ApiRoutes.excludedSubjectPurchases.create).send(body)
      expect((replay.body as RecordBody).id).toBe(id)
      expect((replay.body as RecordBody).void).not.toBeNull()
      const fresh = await asAdminA()
        .post(ApiRoutes.excludedSubjectPurchases.create)
        .send({ ...body, idempotencyKey: `k${randomUUID().replaceAll('-', '')}` })
      expect(fresh.status).toBe(CREATED)
      expect((fresh.body as RecordBody).void).toBeNull()
    })

    it('lets the electronic document of a voided record be captured again, and refuses it while the record stands', async () => {
      const code = randomUUID()
      const make = (key: string) =>
        asAdminA()
          .post(ApiRoutes.excludedSubjectPurchases.create)
          .send({
            idempotencyKey: key,
            purchasedOn: new Date().toISOString().slice(0, 10),
            seller: SELLER,
            documentSeries: SEAL,
            generationCode: code,
            ...CLASSIFICATION,
            lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
          })
      const first = await make(`k${randomUUID().replaceAll('-', '')}`)
      expect(first.status).toBe(CREATED)
      const standing = await make(`k${randomUUID().replaceAll('-', '')}`)
      expect(standing.status).toBe(CONFLICT)
      expect((await voidIt(ctx.adminA, ctx.storeA, (first.body as RecordBody).id)).status).toBe(OK)
      const again = await make(`k${randomUUID().replaceAll('-', '')}`)
      expect(again.status).toBe(CREATED)
    })

    // The code of generation is held by a constraint of the database (a table the triggers feed), not by the service alone: two writers that
    // never meet the service cannot both commit it (the second waits for the first and fails with a unique violation), and a voided record gives
    // it up. The service still takes a named lock on the code only to answer a clean 409 before it reaches the constraint
    it('holds the electronic document on one record that stands, whoever writes it and however many write at once', async () => {
      const code = randomUUID().toUpperCase()
      const one = new pg.Client({ connectionString: connectionUrls().owner })
      const two = new pg.Client({ connectionString: connectionUrls().owner })
      await Promise.all([one.connect(), two.connect()])
      // The sealed seller of any record of the organization has the shape the table asks for: it is copied, never opened
      await record()
      const write = async (client: pg.Client): Promise<string> => {
        const id = randomUUID()
        await client.query(
          `INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, document_series,
             generation_code, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
           SELECT $1, $2, $3, now(), '2', (SELECT seller_encrypted FROM excluded_subject_purchases WHERE organization_id = $2 LIMIT 1), $4, $5, 1000, 0, 0, '1', '2', '2', '1', $6`,
          [id, ctx.orgA.id, `k${randomUUID()}`, SEAL, code, ctx.adminA.id]
        )
        await client.query(
          `INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
           VALUES ($1, $2, $3, 1, 'goods', 'goods', 1000)`,
          [randomUUID(), ctx.orgA.id, id]
        )
        return id
      }
      try {
        await one.query('BEGIN')
        await two.query('BEGIN')
        const first = await write(one)
        // The second is on the line: it waits for the first to end, and fails when it does
        const second = write(two).then(
          () => 'written',
          (error: { code?: string }) => error.code ?? 'failed'
        )
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const waiting = await owner.$queryRaw<
            { n: bigint }[]
          >`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`
          if (Number(waiting[0]?.n ?? 0) >= 1) break
          await sleep(50)
        }
        await one.query('COMMIT')
        expect(await second).toBe('23505')
        await two.query('ROLLBACK')
        // A voided record gives the code up: the right one is written, and then it is held again
        expect((await voidIt(ctx.adminA, ctx.storeA, first)).status).toBe(OK)
        await two.query('BEGIN')
        const third = await write(two)
        await two.query('COMMIT')
        expect(third).not.toBe(first)
        expect(
          await owner.$queryRaw<
            { purchase_id: string }[]
          >`SELECT purchase_id FROM excluded_subject_document_codes WHERE organization_id = ${ctx.orgA.id} AND generation_code = ${code}`
        ).toEqual([{ purchase_id: third }])
        await two.query('BEGIN')
        await expect(write(two)).rejects.toMatchObject({ code: '23505' })
        await two.query('ROLLBACK')
      } finally {
        await Promise.all([one.end(), two.end()])
      }
    })

    it('takes a reason of the closed list and nothing else', async () => {
      const id = await record()
      for (const body of [
        {},
        { reason: 'free text that could carry a name' },
        { reason: ExcludedSubjectVoidReasons.CORRECTION, note: 'extra' },
        { reason: ExcludedSubjectVoidReasons.CORRECTION, rectification: { reason: 'correction' } },
        { reason: ExcludedSubjectVoidReasons.CORRECTION, rectification: { reason: 'x', note: 'y' } }
      ]) {
        expect((await voidIt(ctx.adminA, ctx.storeA, id, body)).status).toBe(BAD_REQUEST)
      }
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
    })

    it('asks for the permission over the purchases, and never shows or voids the record of another organization', async () => {
      const id = await record()
      expect((await voidIt(noPurchases, ctx.storeA, id)).status).toBe(FORBIDDEN)
      expect((await voidIt(ctx.adminB, ctx.storeB, id)).status).toBe(NOT_FOUND)
      expect((await voidIt(ctx.adminA, ctx.storeA, randomUUID())).status).toBe(NOT_FOUND)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
      // The one with only the permission over the purchases may void a record that no export held
      expect((await voidIt(noFiscal, ctx.storeA, id)).status).toBe(OK)
    })

    it('keeps the privileges of the void: the application role adds and reads only, the worker reads only, and nobody empties it', async () => {
      const can = async (role: string, privilege: string): Promise<boolean> =>
        (
          await owner.$queryRaw<
            { ok: boolean }[]
          >`SELECT has_table_privilege(${role}, 'excluded_subject_purchase_voids', ${privilege}) AS ok`
        )[0]?.ok === true
      expect(await can('platform_app', 'SELECT')).toBe(true)
      expect(await can('platform_app', 'INSERT')).toBe(true)
      for (const privilege of ['UPDATE', 'DELETE', 'TRUNCATE']) {
        expect(await can('platform_app', privilege)).toBe(false)
        expect(await can('platform_worker', privilege)).toBe(false)
      }
      expect(await can('platform_worker', 'SELECT')).toBe(true)
      expect(await can('platform_worker', 'INSERT')).toBe(false)
      // The table of the codes is written by the two triggers (definer functions) and by nobody else: no privilege to write, for either role
      for (const role of ['platform_app', 'platform_worker']) {
        for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          const held = await owner.$queryRaw<
            { ok: boolean }[]
          >`SELECT has_table_privilege(${role}, 'excluded_subject_document_codes', ${privilege}) AS ok`
          expect(held[0]?.ok).toBe(false)
        }
        const read = await owner.$queryRaw<
          { ok: boolean }[]
        >`SELECT has_table_privilege(${role}, 'excluded_subject_document_codes', 'SELECT') AS ok`
        expect(read[0]?.ok).toBe(true)
      }
      await expect(
        owner.$executeRawUnsafe('TRUNCATE excluded_subject_purchase_voids')
      ).rejects.toThrow(/EXCLUDED_SUBJECT_PURCHASE_VOID_IMMUTABLE/u)
    })

    it('refuses a statement of the application role on the table of the codes: it cannot release a code without voiding, nor hold one that nobody owns', async () => {
      const code = randomUUID().toUpperCase()
      const id = await record({ documentSeries: SEAL, generationCode: code })
      const app = new pg.Client({ connectionString: connectionUrls().app })
      await app.connect()
      const asApp = async (sql: string, values: unknown[]): Promise<string | undefined> => {
        await app.query('BEGIN')
        try {
          await app.query(
            "SELECT set_config('app.organization_ids', $1, true), set_config('app.store_ids', $2, true)",
            [ctx.orgA.id, ctx.storeA.id]
          )
          await app.query(sql, values)
          return undefined
        } catch (error) {
          return (error as { code?: string }).code
        } finally {
          await app.query('ROLLBACK')
        }
      }
      const table = 'excluded_subject_document_codes'
      try {
        // 42501: insufficient privilege
        expect(
          await asApp(`DELETE FROM ${table} WHERE organization_id = $1 AND generation_code = $2`, [
            ctx.orgA.id,
            code
          ])
        ).toBe('42501')
        expect(
          await asApp(
            `INSERT INTO ${table} (organization_id, generation_code, purchase_id) VALUES ($1, 'OCCUPIED-' || $2, $3)`,
            [ctx.orgA.id, code, id]
          )
        ).toBe('42501')
        expect(
          await asApp(
            `UPDATE ${table} SET purchase_id = $3 WHERE organization_id = $1 AND generation_code = $2`,
            [ctx.orgA.id, code, id]
          )
        ).toBe('42501')
        expect(await asApp(`TRUNCATE ${table}`, [])).toBe('42501')
        // What the triggers do for the application role still works: the code is held, and a void releases it so the record is captured again
        const held = await owner.$queryRaw<
          { purchase_id: string }[]
        >`SELECT purchase_id FROM excluded_subject_document_codes WHERE organization_id = ${ctx.orgA.id} AND generation_code = ${code}`
        expect(held).toEqual([{ purchase_id: id }])
        expect((await voidIt(ctx.adminA, ctx.storeA, id)).status).toBe(OK)
        expect(
          await owner.excludedSubjectDocumentCode.count({
            where: { organizationId: ctx.orgA.id, generationCode: code }
          })
        ).toBe(0)
        const again = await record({ documentSeries: SEAL, generationCode: code })
        expect(again).not.toBe(id)
      } finally {
        await app.end()
      }
    })

    it('is append-only for the owner of the table too, one per record, and of a closed list in the database as well', async () => {
      const id = await record()
      expect((await voidIt(ctx.adminA, ctx.storeA, id)).status).toBe(OK)
      const row = await owner.excludedSubjectPurchaseVoid.findFirstOrThrow({
        where: { purchaseId: id }
      })
      await expect(
        owner.excludedSubjectPurchaseVoid.update({
          where: { id: row.id },
          data: { reason: 'correction' }
        })
      ).rejects.toThrow(/EXCLUDED_SUBJECT_PURCHASE_VOID_IMMUTABLE/u)
      await expect(
        owner.excludedSubjectPurchaseVoid.delete({ where: { id: row.id } })
      ).rejects.toThrow(/EXCLUDED_SUBJECT_PURCHASE_VOID_IMMUTABLE/u)
      await expect(
        owner.excludedSubjectPurchaseVoid.create({
          data: {
            organizationId: ctx.orgA.id,
            purchaseId: id,
            reason: 'correction',
            voidedBy: ctx.adminA.id
          }
        })
      ).rejects.toThrow()
      const other = await record()
      await expect(
        owner.excludedSubjectPurchaseVoid.create({
          data: {
            organizationId: ctx.orgA.id,
            purchaseId: other,
            reason: 'free text',
            voidedBy: ctx.adminA.id
          }
        })
      ).rejects.toThrow()
    })
  })

  describe('the invoice 14 of the record', () => {
    // The states of the invoice: only the ones that are not voided stand in the way. A refused invalidation leaves the document accepted, so it
    // still stands in the way; an invoice that was accepted and then invalidated (voided) leaves room
    const blocking: [string, Record<string, unknown>][] = [
      ['queued', { status: FiscalDocumentStatus.QUEUED }],
      ['submitted', { status: FiscalDocumentStatus.SUBMITTED }],
      ['accepted', {}],
      [
        'accepted with an invalidation in flight',
        { voidClaimKey: 'claim', voidClaimUntil: new Date(Date.now() + 60_000) }
      ],
      [
        'accepted with an invalidation sent and not answered',
        { voidEventCode: randomUUID().toUpperCase(), voidEventAt: new Date() }
      ],
      ['accepted with an invalidation refused', { voidRejectedAt: new Date() }],
      ['rejected (a person may retry it)', { status: FiscalDocumentStatus.REJECTED }]
    ]
    it.each(blocking)('refuses to void a record whose invoice is %s', async (_name, extra) => {
      const id = await record()
      await invoiceOf(id, extra)
      const refused = await voidIt(ctx.adminA, ctx.storeA, id)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.conflict).toBe(ExcludedSubjectConflicts.HAS_LIVE_INVOICE)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
    })

    it('voids a record whose invoice was invalidated, and refuses a new invoice for it', async () => {
      const id = await record()
      await invoiceOf(id, {
        status: FiscalDocumentStatus.VOIDED,
        voidedAt: new Date(),
        voidReason: 'fixture'
      })
      expect((await voidIt(ctx.adminA, ctx.storeA, id)).status).toBe(OK)
      const refused = await issue(ctx.adminA, id)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata?.reason).toBe(FiscalConflictReasons.PURCHASE_RECORD_VOIDED)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: id } })).toBe(1)
    })

    it('does not issue an invoice for a voided record, and does not void a record that has one', async () => {
      const voided = await record()
      expect((await voidIt(ctx.adminA, ctx.storeA, voided)).status).toBe(OK)
      expect((await issue(ctx.adminA, voided)).status).toBe(CONFLICT)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: voided } })).toBe(0)
      const invoiced = await record()
      expect((await issue(ctx.adminA, invoiced)).status).toBe(CREATED)
      expect((await voidIt(ctx.adminA, ctx.storeA, invoiced)).status).toBe(CONFLICT)
    })
  })

  describe('voiding and issuing the invoice at the same time', () => {
    const lockKey = (id: string) => FiscalAnnexLocks.excludedSubjectPurchase(ctx.orgA.id, id)
    // Holds the lock of the record from outside, so both requests are on the line before either runs, then lets them go in the order they came.
    // `start` sends the requests and returns what to check once they are answered
    const holding = async (
      id: string,
      start: (waiting: (count: number) => Promise<void>) => Promise<() => Promise<void>>
    ): Promise<void> => {
      const holder = new pg.Client({ connectionString: connectionUrls().owner })
      await holder.connect()
      await holder.query('BEGIN')
      await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey(id)])
      let check: (() => Promise<void>) | undefined
      // How many requests wait for the lock now (the order they came in is the order of the queue): asked from the connection that holds it
      const waiting = async (count: number): Promise<void> => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const { rows } = await holder.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
          )
          if (Number(rows[0]?.n ?? 0) >= count) return
          await sleep(50)
        }
        throw new Error(`${count} requests never waited for the lock of the record`)
      }
      try {
        check = await start(waiting)
      } finally {
        await holder.query('COMMIT')
        await holder.end()
      }
      await check?.()
    }

    it('serializes them whichever comes first: the void first leaves no invoice, the invoice first refuses the void', async () => {
      const voidFirst = await record()
      await holding(voidFirst, async waiting => {
        // A request of supertest is sent when it is awaited: `Promise.resolve` sends it now
        const voided = Promise.resolve(voidIt(ctx.adminA, ctx.storeA, voidFirst))
        await waiting(1)
        const issued = Promise.resolve(issue(ctx.adminA, voidFirst))
        await waiting(2)
        // Both are waiting on the lock of the record: nothing has been written yet
        expect(
          await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: voidFirst } })
        ).toBe(0)
        expect(await owner.fiscalDocument.count({ where: { purchaseId: voidFirst } })).toBe(0)
        return async () => {
          expect((await voided).status).toBe(OK)
          const refused = await issued
          expect(refused.status).toBe(CONFLICT)
          expect(errorOf(refused).metadata?.reason).toBe(
            FiscalConflictReasons.PURCHASE_RECORD_VOIDED
          )
        }
      })
      expect(await owner.fiscalDocument.count({ where: { purchaseId: voidFirst } })).toBe(0)

      const issueFirst = await record()
      await holding(issueFirst, async waiting => {
        const issued = Promise.resolve(issue(ctx.adminA, issueFirst))
        await waiting(1)
        const voided = Promise.resolve(voidIt(ctx.adminA, ctx.storeA, issueFirst))
        await waiting(2)
        return async () => {
          expect((await issued).status).toBe(CREATED)
          const refused = await voided
          expect(refused.status).toBe(CONFLICT)
          expect(errorOf(refused).metadata?.conflict).toBe(
            ExcludedSubjectConflicts.HAS_LIVE_INVOICE
          )
        }
      })
      expect(
        await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: issueFirst } })
      ).toBe(0)
    })

    it('never leaves a voided record with a live invoice, however the two requests meet', async () => {
      for (let round = 0; round < 6; round += 1) {
        const id = await record()
        const [voided, issued] = await Promise.all([
          voidIt(ctx.adminA, ctx.storeA, id),
          issue(ctx.adminA, id)
        ])
        // Exactly one of them wins
        expect([voided.status, issued.status].filter(status => status < CONFLICT)).toHaveLength(1)
        const isVoided =
          (await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })) > 0
        const live = await owner.fiscalDocument.count({
          where: { purchaseId: id, status: { not: FiscalDocumentStatus.VOIDED } }
        })
        expect(isVoided && live > 0).toBe(false)
        expect(isVoided || live > 0).toBe(true)
      }
    })
  })

  describe('a record that an exported annex 5 held', () => {
    it('is not voided without a rectification, and the refusal names the months and changes nothing', async () => {
      const day = monthBack(3).day
      const id = await record({ purchasedOn: day })
      expect((await api(app, rectifier, ctx.storeA).get(annexUrl(3))).status).toBe(OK)
      const refused = await voidIt(ctx.adminA, ctx.storeA, id)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata).toMatchObject({
        conflict: ExcludedSubjectConflicts.RECORD_EXPORTED,
        months: [monthBack(3).key]
      })
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
    })

    it('is voided with a rectification by who manages the fiscal documents of every store, and not by who manages them in one', async () => {
      const day = monthBack(4).day
      const id = await record({ purchasedOn: day })
      expect((await api(app, rectifier, ctx.storeA).get(annexUrl(4))).status).toBe(OK)
      // The administrator of A holds the permission in one store of the organization only
      const partial = await voidIt(ctx.adminA, ctx.storeA, id, {
        reason: ExcludedSubjectVoidReasons.CORRECTION,
        rectification: RECTIFICATION
      })
      expect(partial.status).toBe(FORBIDDEN)
      // The one with no fiscal permission at all
      expect(
        (
          await voidIt(noFiscal, ctx.storeA, id, {
            reason: ExcludedSubjectVoidReasons.CORRECTION,
            rectification: RECTIFICATION
          })
        ).status
      ).toBe(FORBIDDEN)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
      const done = await voidIt(rectifier, ctx.storeA, id, {
        reason: ExcludedSubjectVoidReasons.CORRECTION,
        rectification: RECTIFICATION
      })
      expect(done.status).toBe(OK)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.EXCLUDED_SUBJECT_PURCHASE_VOIDED,
        resourceId: id
      })
      expect(entry?.metadata).toEqual({
        reason: ExcludedSubjectVoidReasons.CORRECTION,
        rectificationReason: RECTIFICATION.reason,
        months: [monthBack(4).key]
      })
    })

    it('goes out of the annex when the month is exported again, as removed since the export, and the earlier constancia is kept as it was', async () => {
      const day = monthBack(5).day
      const kept = await record({ purchasedOn: day })
      const gone = await record({ purchasedOn: day })
      const first = await api(app, rectifier, ctx.storeA).get(annexUrl(5))
      expect(first.status).toBe(OK)
      expect(rowsOf(first.text)).toHaveLength(2)
      expect(
        (
          await voidIt(rectifier, ctx.storeA, gone, {
            reason: ExcludedSubjectVoidReasons.DATA_ENTRY_ERROR,
            rectification: RECTIFICATION
          })
        ).status
      ).toBe(OK)
      const again = await api(app, rectifier, ctx.storeA).get(annexUrl(5))
      expect(again.status).toBe(OK)
      expect(rowsOf(again.text)).toHaveLength(1)
      expect(notices(again)).toContain(`${FiscalAnnexNotices.REMOVED_SINCE_EXPORT}=1`)
      expect(notices(again)).not.toContain(FiscalAnnexNotices.CHANGED_SINCE_EXPORT)
      const [before, after] = await exportsOf(5)
      expect(before?.purchaseItems.map(item => [item.purchaseId, item.included]).sort()).toEqual(
        [
          [kept, true],
          [gone, true]
        ].sort()
      )
      expect(after?.rowCount).toBe(1)
      expect(after?.sourcesSha256).not.toBe(before?.sourcesSha256)
      expect(after?.purchaseItems.find(item => item.purchaseId === gone)?.included).toBe(false)
      expect(after?.purchaseItems.find(item => item.purchaseId === kept)?.included).toBe(true)
      // And a third export of the same month writes nothing more
      await api(app, rectifier, ctx.storeA).get(annexUrl(5))
      expect(await exportsOf(5)).toHaveLength(2)
    })

    it('leaves a voided record that nobody exported out of the file, with no notice of removal', async () => {
      const day = monthBack(6).day
      await record({ purchasedOn: day })
      const voided = await record({ purchasedOn: day })
      expect((await voidIt(ctx.adminA, ctx.storeA, voided)).status).toBe(OK)
      const file = await api(app, rectifier, ctx.storeA).get(annexUrl(6))
      expect(file.status).toBe(OK)
      expect(rowsOf(file.text)).toHaveLength(1)
      expect(notices(file)).not.toContain(FiscalAnnexNotices.REMOVED_SINCE_EXPORT)
    })
  })

  describe('the invalidation of the invoice 14 of an exported record', () => {
    const exportedWithInvoice = async (back: number) => {
      const day = monthBack(back).day
      const purchaseId = await record({ purchasedOn: day })
      const made = await issue(ctx.adminA, purchaseId)
      expect(made.status).toBe(CREATED)
      const id = (made.body as DocumentBody).data.id
      await documents.submit(ctx.orgA.id, id)
      const accepted = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(accepted.status).toBe(FiscalDocumentStatus.ACCEPTED)
      return { purchaseId, id }
    }
    const invalidate = (who: Actor, id: string, body: object = {}) =>
      api(app, who, ctx.storeA)
        .post(ApiRoutes.fiscal.documents.void(id))
        .send({ reason: 'issued by mistake', ...body })

    it('asks for the rectification, and the refusal leaves no claim and no state', async () => {
      const { id } = await exportedWithInvoice(7)
      expect((await api(app, rectifier, ctx.storeA).get(annexUrl(7))).status).toBe(OK)
      const refused = await invalidate(ctx.adminA, id)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata).toMatchObject({
        reason: FiscalConflictReasons.PURCHASE_INVOICE_EXPORTED,
        months: [monthBack(7).key]
      })
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(row).toMatchObject({
        status: FiscalDocumentStatus.ACCEPTED,
        voidClaimKey: null,
        voidClaimUntil: null,
        voidEventCode: null
      })
      // Not enough to hold the permission in one store of the organization
      const partial = await invalidate(ctx.adminA, id, { rectification: RECTIFICATION })
      expect(partial.status).toBe(FORBIDDEN)
      expect(await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: FiscalDocumentStatus.ACCEPTED,
        voidClaimKey: null
      })
    })

    it('is invalidated with the rectification of who may rectify, and the record can be voided after it', async () => {
      const { purchaseId, id } = await exportedWithInvoice(8)
      expect((await api(app, rectifier, ctx.storeA).get(annexUrl(8))).status).toBe(OK)
      const done = await invalidate(rectifier, id, { rectification: RECTIFICATION })
      expect(done.status).toBe(OK)
      expect((done.body as DocumentBody).data.status).toBe(FiscalDocumentStatus.VOIDED)
      // The record still needs its own rectification: an export held it
      expect((await voidIt(ctx.adminA, ctx.storeA, purchaseId)).status).toBe(CONFLICT)
      expect(
        (
          await voidIt(rectifier, ctx.storeA, purchaseId, {
            reason: ExcludedSubjectVoidReasons.CORRECTION,
            rectification: RECTIFICATION
          })
        ).status
      ).toBe(OK)
    })

    it('asks for the rectification when the record was exported before its invoice was made', async () => {
      const day = monthBack(10).day
      const purchaseId = await record({ purchasedOn: day })
      expect((await api(app, rectifier, ctx.storeA).get(annexUrl(10))).status).toBe(OK)
      const made = await issue(ctx.adminA, purchaseId)
      expect(made.status).toBe(CREATED)
      const id = (made.body as DocumentBody).data.id
      await documents.submit(ctx.orgA.id, id)
      const refused = await invalidate(ctx.adminA, id)
      expect(refused.status).toBe(CONFLICT)
      expect(errorOf(refused).metadata).toMatchObject({
        reason: FiscalConflictReasons.PURCHASE_INVOICE_EXPORTED,
        months: [monthBack(10).key]
      })
      expect((await invalidate(rectifier, id, { rectification: RECTIFICATION })).status).toBe(OK)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_DOCUMENT_VOIDED,
        resourceId: id
      })
      expect(entry?.metadata).toMatchObject({
        rectificationReason: RECTIFICATION.reason,
        months: [monthBack(10).key]
      })
    })

    it('asks for nothing when no export held the invoice, and the same invalidation twice at once is still one', async () => {
      const { purchaseId, id } = await exportedWithInvoice(9)
      const [one, two] = await Promise.all([invalidate(ctx.adminA, id), invalidate(ctx.adminA, id)])
      // The second request is the same invalidation: it is refused while the first is in flight or answers the same document, never two sent
      expect([one.status, two.status].includes(OK)).toBe(true)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(row.status).toBe(FiscalDocumentStatus.VOIDED)
      expect((await voidIt(ctx.adminA, ctx.storeA, purchaseId)).status).toBe(OK)
    })
  })
})
