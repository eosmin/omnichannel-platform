import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import { FiscalDocumentKind, FiscalDocumentStatus } from '@platform/core/domain'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { unopenableSealed } from '../helpers/sealed-fixture'

const CREATED = 201
const INTEGRITY_VIOLATION = '23000'
const CHECK_VIOLATION = '23514'
const INSUFFICIENT_PRIVILEGE = '42501'
const DAY_MS = 24 * 60 * 60 * 1000
const DAY_SECONDS = 86_400
const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const CALL = 'SELECT fiscal_abandon_purchase_document($1, $2, $3, $4::bigint, $5) AS changed'

// The way out of an invoice of an excluded subject that the authority refused for good (D16-B), as the database holds it: one function writes the
// status, a floor on the wait that no caller can lower, evidence that nobody changes, and the record is free again once the invoice is given up.
describe('Giving up a refused invoice of an excluded subject (the database)', () => {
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
    sequenceNumber: 6_000_000 + (nextSequence += 1),
    documentType: '14',
    status: FiscalDocumentStatus.REJECTED,
    attempts: 1,
    rejectedAt: new Date(Date.now() - 3 * DAY_MS),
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
  async function refused(
    extra: Record<string, unknown> = {}
  ): Promise<{ id: string; purchaseId: string }> {
    const purchaseId = await record()
    const document = await owner.fiscalDocument.create({
      data: invoiceData(purchaseId, extra),
      select: { id: true }
    })
    return { id: document.id, purchaseId }
  }

  // A connection of the application role in the context of A and of a person, inside a transaction the caller ends
  const asApp = async (person: string | null = 'person-a'): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: connectionUrls().app })
    await client.connect()
    await client.query('BEGIN')
    await client.query(
      "SELECT set_config('app.organization_ids', $1, true), set_config('app.store_ids', $2, true)",
      [ctx.orgA.id, ctx.storeA.id]
    )
    if (person !== null) await client.query("SELECT set_config('app.user_id', $1, true)", [person])
    return client
  }
  const abandon = async (
    client: pg.Client,
    id: string,
    state = 'rejected',
    window = DAY_SECONDS
  ): Promise<boolean> =>
    (await client.query<{ changed: boolean }>(CALL, [ctx.orgA.id, id, state, window, null])).rows[0]
      ?.changed === true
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
  const statusOf = async (id: string): Promise<string | undefined> =>
    (await owner.fiscalDocument.findUnique({ where: { id }, select: { status: true } }))?.status

  describe('the function', () => {
    it('gives up a refused invoice whose wait is over, writes its evidence with the person of the context, and does it once', async () => {
      const { id } = await refused()
      const client = await asApp('person-a')
      try {
        expect(await abandon(client, id, 'not_found')).toBe(true)
        expect(await abandon(client, id, 'not_found')).toBe(false)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      expect(await statusOf(id)).toBe('abandoned')
      const evidence = await owner.fiscalDocumentAbandonment.findMany({ where: { documentId: id } })
      expect(evidence).toHaveLength(1)
      expect(evidence[0]).toMatchObject({ decidedBy: 'person-a', consultState: 'not_found' })
    })

    it('refuses a wait under the floor, whoever asks, and changes nothing', async () => {
      const { id } = await refused()
      const client = await asApp()
      try {
        const short = await failure(() => abandon(client, id, 'rejected', DAY_SECONDS - 1))
        expect(short.code).toBe(CHECK_VIOLATION)
        expect(short.message).toMatch(/FISCAL_ABANDON_WINDOW_TOO_SHORT/u)
      } finally {
        await client.query('ROLLBACK')
        await client.end()
      }
      expect(await statusOf(id)).toBe('rejected')
      expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(0)
    })

    it('answers false, changing nothing, when the refusal is still current, or the invoice is not a refused one', async () => {
      const current = await refused({ rejectedAt: new Date() })
      const accepted = await refused({ status: FiscalDocumentStatus.ACCEPTED, rejectedAt: null })
      const noMoment = await refused({ rejectedAt: null })
      const client = await asApp()
      try {
        expect(await abandon(client, current.id)).toBe(false)
        expect(await abandon(client, accepted.id)).toBe(false)
        expect(await abandon(client, noMoment.id)).toBe(false)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      expect(await statusOf(current.id)).toBe('rejected')
      expect(await statusOf(accepted.id)).toBe('accepted')
      expect(
        await owner.fiscalDocumentAbandonment.count({
          where: { documentId: { in: [current.id, accepted.id, noMoment.id] } }
        })
      ).toBe(0)
    })

    it('refuses a context with no person, an organization that is not the context, and an answer that is not a refusal', async () => {
      const { id } = await refused()
      const nobody = await asApp(null)
      try {
        expect((await failure(() => abandon(nobody, id))).code).toBe(INSUFFICIENT_PRIVILEGE)
      } finally {
        await nobody.query('ROLLBACK')
        await nobody.end()
      }
      const stranger = await asApp()
      try {
        const other = await failure(() =>
          stranger.query(CALL, [ctx.orgB.id, id, 'rejected', DAY_SECONDS, null])
        )
        expect(other.code).toBe(INSUFFICIENT_PRIVILEGE)
      } finally {
        await stranger.query('ROLLBACK')
        await stranger.end()
      }
      for (const state of ['accepted', 'unknown', '']) {
        const client = await asApp()
        try {
          expect((await failure(() => abandon(client, id, state))).code).toBe(CHECK_VIOLATION)
        } finally {
          await client.query('ROLLBACK')
          await client.end()
        }
      }
      expect(await statusOf(id)).toBe('rejected')
    })
  })

  describe('what the function asks of the invoice and of the answer', () => {
    it('does not give up an invoice that is kept in a contingency, and leaves it refused with no evidence', async () => {
      const { id } = await refused()
      await owner.$executeRaw`
        INSERT INTO fiscal_contingencies (id, organization_id, provider_id, environment, status, origin, reason, event_code, started_at, ended_at, reported_at, window_ends_at, updated_at)
        VALUES ('abandon-held-c', ${ctx.orgA.id}, 'simulator', 'sandbox', 'reported', 'user', 'r', ${`abandon-held-${randomUUID()}`}, now(), now(), now(), now(), now())`
      await owner.$executeRaw`UPDATE fiscal_documents SET contingency_id = 'abandon-held-c' WHERE id = ${id}`
      const client = await asApp()
      try {
        expect(await abandon(client, id)).toBe(false)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      expect(await statusOf(id)).toBe('rejected')
      expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(0)
    })

    it('counts the wait it is told: a longer window than the age of the refusal gives nothing up, the age itself does', async () => {
      const { id } = await refused()
      const client = await asApp()
      try {
        // The refusal is three days old: a window of five days is not over, and of three days less a second is
        expect(await abandon(client, id, 'rejected', 5 * DAY_SECONDS)).toBe(false)
        expect(await abandon(client, id, 'rejected', 3 * DAY_SECONDS + 60)).toBe(false)
        expect(await abandon(client, id, 'rejected', 3 * DAY_SECONDS - 60)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      expect(await statusOf(id)).toBe('abandoned')
    })

    it('writes the whole row of the evidence, with the digest it is given, and refuses a digest that is not one', async () => {
      const { id, purchaseId } = await refused()
      const digest = 'a'.repeat(64)
      const bad = await asApp()
      try {
        const malformed = await failure(() =>
          bad.query(CALL, [ctx.orgA.id, id, 'rejected', DAY_SECONDS, 'not-a-digest'])
        )
        expect(malformed.code).toBe(CHECK_VIOLATION)
      } finally {
        await bad.query('ROLLBACK')
        await bad.end()
      }
      expect(await statusOf(id)).toBe('rejected')
      const client = await asApp('person-a')
      try {
        const done = await client.query<{ changed: boolean }>(CALL, [
          ctx.orgA.id,
          id,
          'rejected',
          DAY_SECONDS,
          digest
        ])
        expect(done.rows[0]?.changed).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      const document = await owner.fiscalDocument.findUniqueOrThrow({
        where: { id },
        select: { rejectedAt: true }
      })
      const row = await owner.fiscalDocumentAbandonment.findFirstOrThrow({
        where: { documentId: id }
      })
      expect(row).toMatchObject({
        organizationId: ctx.orgA.id,
        documentId: id,
        purchaseId,
        consultState: 'rejected',
        evidenceDigest: digest,
        decidedBy: 'person-a'
      })
      expect(row.rejectedAt).toEqual(document.rejectedAt)
      expect(row.decidedAt.getTime()).toBeGreaterThan(0)
    })
  })

  describe('the record after a give-up of a substitute', () => {
    const substitute = (
      purchaseId: string,
      replaces: string,
      extra: Record<string, unknown> = {}
    ) =>
      owner.fiscalDocument.create({
        data: { ...invoiceData(purchaseId, extra), replacesDocumentId: replaces },
        select: { id: true }
      })

    it('takes a new substitute once the refused one is given up (the index of the substitutes does not count it)', async () => {
      const purchaseId = await record()
      const original = await owner.fiscalDocument.create({
        data: invoiceData(purchaseId, {
          status: FiscalDocumentStatus.ACCEPTED,
          rejectedAt: null,
          attempts: 0
        }),
        select: { id: true }
      })
      const first = await substitute(purchaseId, original.id)
      const blocked = await failure(() =>
        substitute(purchaseId, original.id, {
          status: FiscalDocumentStatus.QUEUED,
          rejectedAt: null
        })
      )
      expect(blocked.message).toMatch(
        /uq_fiscal_documents_live_purchase_replacement|Unique constraint/u
      )
      const client = await asApp()
      try {
        expect(await abandon(client, first.id)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      const second = await substitute(purchaseId, original.id, {
        status: FiscalDocumentStatus.QUEUED,
        rejectedAt: null
      })
      expect(second.id).not.toBe(first.id)
    })

    it('takes an invoice that replaces nothing once the substitute is given up (the clause of the scope trigger does not count it)', async () => {
      const purchaseId = await record()
      const original = await owner.fiscalDocument.create({
        data: invoiceData(purchaseId, {
          status: FiscalDocumentStatus.VOIDED,
          rejectedAt: null,
          attempts: 0,
          voidedAt: new Date(),
          voidReason: 'fixture'
        }),
        select: { id: true }
      })
      const sub = await substitute(purchaseId, original.id)
      const refusedNew = await failure(() =>
        owner.fiscalDocument.create({
          data: invoiceData(purchaseId, { status: FiscalDocumentStatus.QUEUED, rejectedAt: null })
        })
      )
      expect(refusedNew.message).toMatch(/replaces nothing|Unique constraint/u)
      const client = await asApp()
      try {
        expect(await abandon(client, sub.id)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      const fresh = await owner.fiscalDocument.create({
        data: invoiceData(purchaseId, { status: FiscalDocumentStatus.QUEUED, rejectedAt: null }),
        select: { id: true }
      })
      expect(fresh.id).toBeTruthy()
    })
  })

  describe('the door of the guard', () => {
    it('is the only way: a direct UPDATE, even with the setting turned on by hand, is refused', async () => {
      const { id } = await refused()
      const client = await asApp()
      try {
        const direct = await failure(() =>
          client.query("UPDATE fiscal_documents SET status = 'abandoned' WHERE id = $1", [id])
        )
        expect(direct.code).toBe(INTEGRITY_VIOLATION)
        await client.query('ROLLBACK')
        await client.query('BEGIN')
        // The context is local to the transaction: it is set again, so the row is visible when row level security is on
        await client.query(
          "SELECT set_config('app.organization_ids', $1, true), set_config('app.store_ids', $2, true), set_config('app.fiscal_abandon', 'on', true)",
          [ctx.orgA.id, ctx.storeA.id]
        )
        const byHand = await failure(() =>
          client.query("UPDATE fiscal_documents SET status = 'abandoned' WHERE id = $1", [id])
        )
        expect(byHand.code).toBe(INTEGRITY_VIOLATION)
      } finally {
        await client.query('ROLLBACK')
        await client.end()
      }
      expect(await statusOf(id)).toBe('rejected')
    })

    it('does not let the owner reach abandoned without the function, or leave it afterwards', async () => {
      const { id } = await refused()
      await expect(
        owner.$executeRaw`UPDATE fiscal_documents SET status = 'abandoned' WHERE id = ${id}`
      ).rejects.toThrow(/abandoned only by the function/u)
      const client = await asApp()
      try {
        expect(await abandon(client, id)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      await expect(
        owner.$executeRaw`UPDATE fiscal_documents SET status = 'rejected' WHERE id = ${id}`
      ).rejects.toThrow(/abandoned fiscal document does not change/u)
      await expect(
        owner.$executeRaw`UPDATE fiscal_documents SET total_cents = 1 WHERE id = ${id}`
      ).rejects.toThrow(/abandoned fiscal document does not change/u)
    })

    it('changes the status and nothing else, even with the door open: another column in the same statement is refused', async () => {
      const { id } = await refused()
      const holder = new pg.Client({ connectionString: connectionUrls().owner })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query("SELECT set_config('app.fiscal_abandon', 'on', true)")
        const more = await failure(() =>
          holder.query(
            "UPDATE fiscal_documents SET status = 'abandoned', total_cents = 5 WHERE id = $1",
            [id]
          )
        )
        expect(more.code).toBe(INTEGRITY_VIOLATION)
        await holder.query('ROLLBACK')
        // The owner of the function, with the door open by hand, reaches the status alone: the door is what the function holds, nothing more
        await holder.query('BEGIN')
        await holder.query("SELECT set_config('app.fiscal_abandon', 'on', true)")
        const only = await holder.query(
          "UPDATE fiscal_documents SET status = 'abandoned' WHERE id = $1",
          [id]
        )
        expect(only.rowCount).toBe(1)
      } finally {
        await holder.query('ROLLBACK')
        await holder.end()
      }
      expect(await statusOf(id)).toBe('rejected')
    })

    it('is never the status of a document that is made: an INSERT with it is refused', async () => {
      const purchaseId = await record()
      await expect(
        owner.fiscalDocument.create({
          data: invoiceData(purchaseId, { status: FiscalDocumentStatus.ABANDONED })
        })
      ).rejects.toThrow(/not made abandoned/u)
    })

    it('moves the moment of the last change with the status', async () => {
      const { id } = await refused()
      const before = await owner.fiscalDocument.findUniqueOrThrow({
        where: { id },
        select: { updatedAt: true }
      })
      const client = await asApp()
      try {
        expect(await abandon(client, id)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      const after = await owner.fiscalDocument.findUniqueOrThrow({
        where: { id },
        select: { updatedAt: true }
      })
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    })

    it('does not let the owner with the door open by hand move a queued, an accepted or a claimed invoice', async () => {
      const queued = await refused({ status: FiscalDocumentStatus.QUEUED, rejectedAt: null })
      const accepted = await refused({ status: FiscalDocumentStatus.ACCEPTED, rejectedAt: null })
      const claimed = await refused({ claimToken: 'claim-token-fixture' })
      for (const id of [queued.id, accepted.id, claimed.id]) {
        const holder = new pg.Client({ connectionString: connectionUrls().owner })
        await holder.connect()
        try {
          await holder.query('BEGIN')
          await holder.query("SELECT set_config('app.fiscal_abandon', 'on', true)")
          const refusal = await failure(() =>
            holder.query("UPDATE fiscal_documents SET status = 'abandoned' WHERE id = $1", [id])
          )
          expect(refusal.code).toBe(INTEGRITY_VIOLATION)
        } finally {
          await holder.query('ROLLBACK')
          await holder.end()
        }
      }
    })

    it('is for a refused invoice only: a queued one is refused, and a row of another kind cannot hold the status', async () => {
      const queued = await refused({ status: FiscalDocumentStatus.QUEUED, rejectedAt: null })
      await expect(
        owner.$executeRaw`UPDATE fiscal_documents SET status = 'abandoned' WHERE id = ${queued.id}`
      ).rejects.toThrow(/abandoned only by the function/u)
      const check = await owner.$queryRaw<{ def: string }[]>`
        SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_fiscal_documents_abandoned_purchase'`
      expect(check[0]?.def).toMatch(/kind = 'purchase'/u)
    })
  })

  describe('the record', () => {
    it('stays blocked while the invoice is only refused, and is free once it is given up: voided, or invoiced again', async () => {
      const { id, purchaseId } = await refused()
      const client = await asApp()
      try {
        const blocked = await failure(() =>
          client.query(
            `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by) VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
            [randomUUID(), ctx.orgA.id, purchaseId]
          )
        )
        expect(blocked.message).toMatch(/EXCLUDED_SUBJECT_VOID_LIVE_INVOICE/u)
        await client.query('ROLLBACK')
      } finally {
        await client.end()
      }
      const second = await failure(() =>
        owner.fiscalDocument.create({
          data: invoiceData(purchaseId, { status: FiscalDocumentStatus.QUEUED, rejectedAt: null })
        })
      )
      expect(second.message).toMatch(/uq_fiscal_documents_live_purchase|Unique constraint/u)
      const giver = await asApp()
      try {
        expect(await abandon(giver, id)).toBe(true)
        await giver.query('COMMIT')
      } finally {
        await giver.end()
      }
      // Invoiced again: the live-invoice index no longer sees the abandoned one
      const again = await owner.fiscalDocument.create({
        data: invoiceData(purchaseId, { status: FiscalDocumentStatus.QUEUED, rejectedAt: null }),
        select: { id: true }
      })
      expect(again.id).not.toBe(id)
    })

    it('can be voided once its invoice is given up', async () => {
      const { id, purchaseId } = await refused()
      const giver = await asApp()
      try {
        expect(await abandon(giver, id)).toBe(true)
        await giver.query(
          `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by) VALUES ($1, $2, $3, 'correction', 'fixture-user')`,
          [randomUUID(), ctx.orgA.id, purchaseId]
        )
        await giver.query('COMMIT')
      } finally {
        await giver.end()
      }
      expect(await owner.excludedSubjectPurchaseVoid.count({ where: { purchaseId } })).toBe(1)
    })
  })

  describe('a retry that commits first', () => {
    it('wins over a give-up that was waiting on the row: the give-up finds a queued invoice and changes nothing', async () => {
      const { id } = await refused()
      const retrying = new pg.Client({ connectionString: connectionUrls().owner })
      await retrying.connect()
      const giving = await asApp()
      try {
        await retrying.query('BEGIN')
        await retrying.query(
          "UPDATE fiscal_documents SET status = 'queued', rejected_at = NULL WHERE id = $1",
          [id]
        )
        const waiting = abandon(giving, id)
        // The give-up holds on the row lock of the retry; the retry commits and the give-up reads the row as it is then
        await new Promise(resolve => {
          setTimeout(resolve, 300)
        })
        await retrying.query('COMMIT')
        expect(await waiting).toBe(false)
      } finally {
        await giving.query('ROLLBACK')
        await giving.end()
        await retrying.end()
      }
      expect(await statusOf(id)).toBe('queued')
    })

    it('and two gives-up at once write one abandonment and one evidence row', async () => {
      const { id } = await refused()
      const one = await asApp('person-a')
      const two = await asApp('person-b')
      try {
        // Two raw connections, no lock taken before: the second waits on the row of the first and finds it decided
        expect(await abandon(one, id)).toBe(true)
        const waiting = abandon(two, id)
        await new Promise(resolve => {
          setTimeout(resolve, 300)
        })
        await one.query('COMMIT')
        expect(await waiting).toBe(false)
        await two.query('COMMIT')
      } finally {
        await one.end()
        await two.end()
      }
      expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(1)
    })
  })

  describe('the evidence', () => {
    it('is never changed or removed, not even by the owner, and the applications hold no write on it', async () => {
      const { id } = await refused()
      const client = await asApp()
      try {
        expect(await abandon(client, id)).toBe(true)
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
      await expect(
        owner.$executeRaw`UPDATE fiscal_document_abandonments SET decided_by = 'x' WHERE document_id = ${id}`
      ).rejects.toThrow(/FISCAL_ABANDONMENT_IMMUTABLE/u)
      await expect(
        owner.$executeRaw`DELETE FROM fiscal_document_abandonments WHERE organization_id = ${ctx.orgA.id}`
      ).rejects.toThrow(/FISCAL_ABANDONMENT_IMMUTABLE/u)
      for (const role of ['platform_app', 'platform_worker']) {
        for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          const rows = await owner.$queryRawUnsafe<{ ok: boolean }[]>(
            `SELECT has_table_privilege($1, 'fiscal_document_abandonments', $2) AS ok`,
            role,
            privilege
          )
          expect(rows[0]?.ok).toBe(false)
        }
      }
    })
  })

  describe('the evidence table', () => {
    it('refuses a TRUNCATE, even to the owner', async () => {
      await expect(
        owner.$executeRawUnsafe('TRUNCATE fiscal_document_abandonments')
      ).rejects.toThrow(/FISCAL_ABANDONMENT_IMMUTABLE/u)
    })
  })

  describe('the functions', () => {
    it('is executable by the application role only, runs as its owner and pins its search_path', async () => {
      const name = 'fiscal_abandon_purchase_document(text, text, text, bigint, text)'
      for (const [role, expected] of [
        ['platform_app', true],
        ['platform_worker', false]
      ] as const) {
        const rows = await owner.$queryRawUnsafe<{ ok: boolean }[]>(
          `SELECT has_function_privilege($1, '${name}'::regprocedure, 'EXECUTE') AS ok`,
          role
        )
        expect(rows[0]?.ok).toBe(expected)
      }
      const acl = await owner.$queryRaw<
        { public_grants: bigint; config: string[] | null; definer: boolean }[]
      >`SELECT (SELECT count(*) FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_grants,
               p.proconfig AS config, p.prosecdef AS definer
          FROM pg_proc p WHERE p.proname = 'fiscal_abandon_purchase_document'`
      expect(Number(acl[0]?.public_grants)).toBe(0)
      expect(acl[0]?.definer).toBe(true)
      expect(acl[0]?.config?.some(entry => /^search_path=.*pg_temp$/u.test(entry))).toBe(true)
    })
  })
})
