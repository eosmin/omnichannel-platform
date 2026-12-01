import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import { FiscalAnnexLocks, FiscalDocumentKind, FiscalDocumentStatus } from '@platform/core/domain'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { unopenableSealed } from '../helpers/sealed-fixture'

const CREATED = 201
const INTEGRITY_VIOLATION = '23000'
const LOCK_TIMEOUT = '55P03'
const VOID_GUARD = /EXCLUDED_SUBJECT_VOID_LIVE_INVOICE/u
const INVOICE_GUARD = /EXCLUDED_SUBJECT_INVOICE_OF_VOIDED_RECORD/u

const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

// The database holds on its own what the services decide (D20b-3): a void and an invoice 14 that is not voided never coexist for one record, even
// for a statement of the application role that skips the services. Both directions take the lock of the services, so they take turns.
describe('A void and a live invoice of one record never coexist (the database)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let nextSequence = 0

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  async function record(): Promise<string> {
    const made = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
      })
    expect(made.status).toBe(CREATED)
    return (made.body as { id: string }).id
  }
  const invoiceData = (purchaseId: string, extra: Record<string, unknown> = {}) => ({
    organizationId: ctx.orgA.id,
    storeId: ctx.storeA.id,
    orderId: null,
    purchaseId,
    kind: FiscalDocumentKind.PURCHASE,
    sequenceNumber: 5_000_000 + (nextSequence += 1),
    documentType: '14',
    status: FiscalDocumentStatus.ACCEPTED,
    providerId: SIMULATOR_PROVIDER_ID,
    environment: 'sandbox',
    providerData: {},
    issuerSnapshot: {},
    linesSnapshot: { lines: [] },
    receiverEncrypted: unopenableSealed('fixture'),
    totalCents: 20_000,
    taxCents: 0,
    ...extra
  })

  // The same row as `invoiceData`, for a connection that holds its transaction open (the owner, straight to Postgres)
  const invoiceInsert = `INSERT INTO fiscal_documents (id, organization_id, store_id, purchase_id, kind, sequence_number, document_type, status, provider_id,
      environment, provider_data, issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, updated_at)
    VALUES ($1, $2, $3, $4, 'purchase', $5, '14', 'accepted', $6, 'sandbox', '{}', '{}', '{"lines":[]}', $7, 20000, 0, now())`
  const invoiceValues = (purchaseId: string): unknown[] => [
    randomUUID(),
    ctx.orgA.id,
    ctx.storeA.id,
    purchaseId,
    5_000_000 + (nextSequence += 1),
    SIMULATOR_PROVIDER_ID,
    unopenableSealed('fixture')
  ]

  // A connection of the application role in the context of A, inside a transaction the caller ends
  const asApp = async (): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: connectionUrls().app })
    await client.connect()
    await client.query('BEGIN')
    await client.query(
      "SELECT set_config('app.organization_ids', $1, true), set_config('app.store_ids', $2, true)",
      [ctx.orgA.id, ctx.storeA.id]
    )
    return client
  }
  const insertVoid = (client: pg.Client, purchaseId: string): Promise<pg.QueryResult> =>
    client.query(
      `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by)
       VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
      [randomUUID(), ctx.orgA.id, purchaseId]
    )
  const failure = async (
    work: () => Promise<unknown>
  ): Promise<{ code?: string; message: string }> => {
    try {
      await work()
    } catch (error) {
      return error as { code?: string; message: string }
    }
    throw new Error('the statement was accepted')
  }
  const waitingLocks = async (count: number): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await owner.$queryRaw<
        { n: bigint }[]
      >`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
      if (Number(rows[0]?.n ?? 0) >= count) return
      await sleep(50)
    }
    throw new Error('nothing waited for the lock of the record')
  }

  describe('the void', () => {
    const blocking: [string, Record<string, unknown>][] = [
      ['queued', { status: FiscalDocumentStatus.QUEUED }],
      ['submitted', { status: FiscalDocumentStatus.SUBMITTED }],
      [
        'queued in contingency (a flag of the document, not a state)',
        { status: FiscalDocumentStatus.QUEUED }
      ],
      ['draft', { status: FiscalDocumentStatus.DRAFT }],
      ['accepted', {}],
      ['accepted with an invalidation in flight', { voidClaimKey: 'claim' }],
      ['rejected', { status: FiscalDocumentStatus.REJECTED }]
    ]
    it.each(blocking)(
      'is refused to the application role by SQL when the invoice is %s, and nothing is written',
      async (_name, extra) => {
        const id = await record()
        await owner.fiscalDocument.create({ data: invoiceData(id, extra) })
        const client = await asApp()
        try {
          const refused = await failure(() => insertVoid(client, id))
          expect(refused.code).toBe(INTEGRITY_VIOLATION)
          expect(refused.message).toMatch(VOID_GUARD)
        } finally {
          await client.query('ROLLBACK')
          await client.end()
        }
        expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
        // The code of the record is still held: nothing was released
      }
    )

    it('is accepted by SQL when the record has no invoice, or only invoices that were invalidated, and does not look at the sales or at other records', async () => {
      const bare = await record()
      const invalidated = await record()
      await owner.fiscalDocument.create({
        data: invoiceData(invalidated, {
          status: FiscalDocumentStatus.VOIDED,
          voidedAt: new Date(),
          voidReason: 'fixture'
        })
      })
      const other = await record()
      await owner.fiscalDocument.create({ data: invoiceData(other) })
      const client = await asApp()
      try {
        await insertVoid(client, bare)
        await insertVoid(client, invalidated)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      expect(
        await owner.excludedSubjectPurchaseVoid.count({
          where: { purchaseId: { in: [bare, invalidated] } }
        })
      ).toBe(2)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: other } })).toBe(
        0
      )
    })
  })

  describe('the invoice', () => {
    it('is refused by the database for a voided record, and is made for a record that stands', async () => {
      const voided = await record()
      const client = await asApp()
      try {
        await insertVoid(client, voided)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      const refused = await failure(() =>
        owner.fiscalDocument.create({ data: invoiceData(voided) })
      )
      expect(refused.message).toMatch(INVOICE_GUARD)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: voided } })).toBe(0)
      const standing = await record()
      await owner.fiscalDocument.create({ data: invoiceData(standing) })
      expect(await owner.fiscalDocument.count({ where: { purchaseId: standing } })).toBe(1)
    })
  })

  describe('the lock', () => {
    // The key of the database is built in SQL; the services build it in TypeScript. If they differ nothing takes turns, so the test holds the lock
    // with the key of the services and checks that each trigger WAITS for it (lock_timeout), instead of passing through.
    it('is the one of the services: both triggers wait for it', async () => {
      const id = await record()
      const holder = new pg.Client({ connectionString: connectionUrls().owner })
      await holder.connect()
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        FiscalAnnexLocks.excludedSubjectPurchase(ctx.orgA.id, id)
      ])
      const client = await asApp()
      try {
        await client.query("SET LOCAL lock_timeout = '300ms'")
        expect((await failure(() => insertVoid(client, id))).code).toBe(LOCK_TIMEOUT)
      } finally {
        await client.query('ROLLBACK')
        await client.end()
      }
      const timed = await failure(async () => {
        const writer = new pg.Client({ connectionString: connectionUrls().owner })
        await writer.connect()
        try {
          await writer.query('BEGIN')
          await writer.query("SET LOCAL lock_timeout = '300ms'")
          await writer.query(invoiceInsert, invoiceValues(id))
        } finally {
          await writer.query('ROLLBACK')
          await writer.end()
        }
      })
      expect(timed.code).toBe(LOCK_TIMEOUT)
      await holder.query('ROLLBACK')
      await holder.end()
      expect(await owner.fiscalDocument.count({ where: { purchaseId: id } })).toBe(0)
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: id } })).toBe(0)
    })

    it('makes a void and an invoice that meet take turns, in both orders: whoever commits first wins and the other is refused', async () => {
      // The void first (not committed yet): the invoice waits for it and is refused once it commits
      const voidFirst = await record()
      const client = await asApp()
      await insertVoid(client, voidFirst)
      const invoice = failure(() => owner.fiscalDocument.create({ data: invoiceData(voidFirst) }))
      await waitingLocks(1)
      await client.query('COMMIT')
      await client.end()
      expect((await invoice).message).toMatch(INVOICE_GUARD)
      expect(await owner.fiscalDocument.count({ where: { purchaseId: voidFirst } })).toBe(0)

      // The invoice first (not committed yet): the void waits for it and is refused once it commits
      const invoiceFirst = await record()
      let release: () => void = () => undefined
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const writer = new pg.Client({ connectionString: connectionUrls().owner })
      await writer.connect()
      await writer.query('BEGIN')
      await writer.query(invoiceInsert, invoiceValues(invoiceFirst))
      const written = gate.then(async () => {
        await writer.query('COMMIT')
        await writer.end()
      })
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await owner.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`
        if (Number(rows[0]?.n ?? 0) >= 1) break
        await sleep(50)
      }
      const second = await asApp()
      const voided = failure(() => insertVoid(second, invoiceFirst))
      await waitingLocks(1)
      release()
      await written
      const refused = await voided
      await second.query('ROLLBACK')
      await second.end()
      expect(refused.message).toMatch(VOID_GUARD)
      expect(
        await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId: invoiceFirst } })
      ).toBe(0)
    })
  })

  describe('another organization', () => {
    // The two functions look at the organization of the row too. The id of a record is unique on its own, so no real row of another organization
    // can carry the same record id: the rows of B below are written with the foreign keys and the triggers off (replica role, in a transaction
    // that is never committed) with the id of a record of A, and then the triggers are back on for the statement under test.
    const withRowsOfB = async (
      seed: (owner: pg.Client) => Promise<void>,
      statement: (owner: pg.Client) => Promise<unknown>
    ): Promise<{ code?: string; message: string } | undefined> => {
      const client = new pg.Client({ connectionString: connectionUrls().owner })
      await client.connect()
      try {
        await client.query('BEGIN')
        await client.query("SET LOCAL session_replication_role = 'replica'")
        await seed(client)
        await client.query("SET LOCAL session_replication_role = 'origin'")
        // The triggers are back on for the statement under test: a green result must not come from triggers that stayed off
        const role = await client.query<{ role: string }>(
          "SELECT current_setting('session_replication_role') AS role"
        )
        expect(role.rows[0]?.role).toBe('origin')
        try {
          await statement(client)
          return undefined
        } catch (error) {
          return error as { code?: string; message: string }
        }
      } finally {
        await client.query('ROLLBACK')
        await client.end()
      }
    }

    it('does not let a live invoice of B stand in the way of the void of a record of A with the same id', async () => {
      const id = await record()
      const refused = await withRowsOfB(
        async client => {
          await client.query(invoiceInsert, [
            randomUUID(),
            ctx.orgB.id,
            ctx.storeB.id,
            id,
            5_000_000 + (nextSequence += 1),
            SIMULATOR_PROVIDER_ID,
            unopenableSealed('fixture')
          ])
        },
        client =>
          client.query(
            `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by)
             VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
            [randomUUID(), ctx.orgA.id, id]
          )
      )
      expect(refused).toBeUndefined()
    })

    it('does not let a void of B stand in the way of the invoice of a record of A with the same id', async () => {
      const id = await record()
      const refused = await withRowsOfB(
        async client => {
          await client.query(
            `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by)
             VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
            [randomUUID(), ctx.orgB.id, id]
          )
        },
        client =>
          client.query(invoiceInsert, [
            randomUUID(),
            ctx.orgA.id,
            ctx.storeA.id,
            id,
            5_000_000 + (nextSequence += 1),
            SIMULATOR_PROVIDER_ID,
            unopenableSealed('fixture')
          ])
      )
      expect(refused).toBeUndefined()
    })

    it('still refuses inside the organization with the rows of B around (the control of the two cases above)', async () => {
      const id = await record()
      const refused = await withRowsOfB(
        async client => {
          await client.query(invoiceInsert, [
            randomUUID(),
            ctx.orgA.id,
            ctx.storeA.id,
            id,
            5_000_000 + (nextSequence += 1),
            SIMULATOR_PROVIDER_ID,
            unopenableSealed('fixture')
          ])
        },
        client =>
          client.query(
            `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by)
             VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
            [randomUUID(), ctx.orgA.id, id]
          )
      )
      expect(refused?.message).toMatch(VOID_GUARD)
    })
  })

  describe('the functions', () => {
    const names = [
      'guard_excluded_subject_void_live_invoice',
      'guard_excluded_subject_invoice_of_voided_record'
    ]
    it('are not callable by PUBLIC, the application role or the worker, and pin their search_path', async () => {
      for (const name of names) {
        for (const role of ['platform_app', 'platform_worker']) {
          const rows = await owner.$queryRawUnsafe<{ ok: boolean }[]>(
            `SELECT has_function_privilege($1, '${name}()'::regprocedure, 'EXECUTE') AS ok`,
            role
          )
          expect(rows[0]?.ok).toBe(false)
        }
        const acl = await owner.$queryRawUnsafe<
          { public_grants: bigint; config: string[] | null; definer: boolean }[]
        >(
          `SELECT (SELECT count(*) FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_grants,
                  p.proconfig AS config, p.prosecdef AS definer
             FROM pg_proc p WHERE p.proname = $1`,
          name
        )
        expect(Number(acl[0]?.public_grants)).toBe(0)
        expect(acl[0]?.definer).toBe(true)
        expect(acl[0]?.config?.some(entry => /^search_path=.*pg_temp$/u.test(entry))).toBe(true)
      }
    })

    it('are the only triggers added: the sales invoices carry the trigger only for the purchases (WHEN)', async () => {
      const rows = await owner.$queryRaw<
        { def: string }[]
      >`SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'trg_fiscal_documents_no_invoice_of_voided_record'`
      expect(rows).toHaveLength(1)
      expect(rows[0]?.def).toMatch(/WHEN \(\(new\.kind = 'purchase'/iu)
    })
  })
})
