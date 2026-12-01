import { randomBytes, randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'
import pg from 'pg'

import { AuditService } from '@platform/core/audit-module'
import {
  type SellerIndexKey,
  sellerDocumentHash,
  sellerIndexKeyOf
} from '@platform/core/compliance'
import { CredentialCipher, excludedSubjectSellerAad } from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import { connectionUrls, DatabaseRoles, type OwnerClient } from '@platform/core/database-testing'
import { DomainEvents } from '@platform/core/event-bus'
import { Events } from '@platform/core/events'

import { SellerIndexSweeper } from '../../apps/worker/src/credentials/seller-index.sweeper'
import { SellerRetentionEraser } from '../../apps/worker/src/credentials/seller-retention.eraser'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { onWorkerDatabase } from '../helpers/worker-db'

// The blind index of the seller of a purchase from an excluded subject (Step 7.2). What is proved: the sweep fills the rows that have no hash (the ones
// written before the column) with the hash of the document and nothing else moves; a second run, and a second one at the same time, change nothing more;
// a key that changed makes the rows pending BY COUNT (nothing opened) and the sweep makes them again; a seal that no key opens is counted by code, left as
// it was, and does not stop the rest; the guard lets the worker's function change the hash alone and refuses the hash and the seal in one statement, any other
// column, the owner with no door and a role that sets the door's name by hand; the function is the worker's and the organization is the one of its context.
describe('The blind index of the seller of a purchase from an excluded subject', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  const cipher = new CredentialCipher(randomBytes(32))
  const stranger = new CredentialCipher(randomBytes(32))
  const key: SellerIndexKey = sellerIndexKeyOf({
    jwtSecret: 'j'.repeat(40),
    sellerIndexKey: 'a'.repeat(40)
  })
  const nextKey: SellerIndexKey = sellerIndexKeyOf({
    jwtSecret: 'j'.repeat(40),
    sellerIndexKey: 'b'.repeat(40)
  })
  const logged: unknown[] = []
  const logger = {
    setContext: () => undefined,
    error: (entry: unknown) => logged.push(entry),
    info: () => undefined,
    warn: () => undefined
  } as unknown as PinoLogger
  const raw = new pg.Client({ connectionString: connectionUrls().owner })
  const role = DatabaseRoles.WORKER
  const made: string[] = []

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], onWorkerDatabase())
    ctx = await seedTestContext(owner, app, prefix)
    await raw.connect()
  })
  afterAll(async () => {
    await removeAll()
    await raw.end().catch(() => undefined)
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const sweeper = (
    indexKey: SellerIndexKey,
    sealer: CredentialCipher = cipher
  ): SellerIndexSweeper =>
    new SellerIndexSweeper(
      app.get(PrismaService),
      app.get(JobContext),
      sealer,
      app.get(DomainEvents),
      new SellerRetentionEraser(
        app.get(PrismaService),
        app.get(JobContext),
        app.get(AuditService),
        logger
      ),
      indexKey,
      logger
    )

  // One statement writes the header and its concept: the total is checked when it commits. `hash` NULL is a row written before the column existed
  async function makeRow(
    sealer: CredentialCipher,
    documentNumber: string,
    options: { hash?: string; organizationId?: string } = {}
  ): Promise<string> {
    const id = randomUUID()
    const organizationId = options.organizationId ?? ctx.orgA.id
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
        VALUES (${id}, ${organizationId}, ${`index-${id}`}, '2026-11-01'::date, '13', ${Buffer.from(sealer.seal({ documentNumber, name: `Seller ${documentNumber}` }, excludedSubjectSellerAad(organizationId, id)))}::bytea, ${options.hash ?? null}, 1000, 0, 100, '1', '2', '2', '1', 'seller-index-suite')
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'service', 'service', 1000 FROM header`
    made.push(id)
    return id
  }

  // The table is immutable: the owner takes the rows of this suite out with the guards off for this alone
  async function removeAll(): Promise<void> {
    if (made.length === 0) return
    await raw.query('BEGIN')
    try {
      await raw.query('ALTER TABLE excluded_subject_purchase_lines DISABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_purchases DISABLE TRIGGER USER')
      // The history of the decisions names the mark: it goes first (append-only: the guards off for this alone)
      await raw.query('ALTER TABLE excluded_subject_seller_index_decisions DISABLE TRIGGER USER')
      await raw.query(
        'DELETE FROM excluded_subject_seller_index_decisions WHERE organization_id = ANY($1) AND purchase_id = ANY($2)',
        [[ctx.orgA.id, ctx.orgB.id], made]
      )
      await raw.query('ALTER TABLE excluded_subject_seller_index_decisions ENABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_seller_index_marks DISABLE TRIGGER USER')
      await raw.query(
        'DELETE FROM excluded_subject_seller_index_marks WHERE organization_id = ANY($1) AND purchase_id = ANY($2)',
        [[ctx.orgA.id, ctx.orgB.id], made]
      )
      // The concepts of the rows this suite made, by their own ids
      const lines = await raw.query<{ id: string }>(
        'SELECT id FROM excluded_subject_purchase_lines WHERE purchase_id = ANY($1)',
        [made]
      )
      await raw.query('DELETE FROM excluded_subject_purchase_lines WHERE id = ANY($1)', [
        lines.rows.map(line => line.id)
      ])
      await raw.query('DELETE FROM excluded_subject_purchases WHERE id = ANY($1)', [made])
      await raw.query('ALTER TABLE excluded_subject_seller_index_marks ENABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_purchases ENABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_purchase_lines ENABLE TRIGGER USER')
      await raw.query('COMMIT')
    } catch (error) {
      await raw.query('ROLLBACK')
      throw error
    }
  }

  const hashOf = async (id: string): Promise<string | null> =>
    (await owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id } })).sellerDocumentHash

  it('fills the rows with no hash with the hash of the document, moves nothing else, and a second run finds nothing to do', async () => {
    const a = await makeRow(cipher, '012345678')
    const b = await makeRow(cipher, '01234567-8')
    const c = await makeRow(cipher, '999999999')
    const before = await owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id: a } })

    expect(await sweeper(key).pending(ctx.orgA.id)).toBeGreaterThanOrEqual(3)
    const report = await sweeper(key).run(ctx.orgA.id)

    expect(report.indexed).toBeGreaterThanOrEqual(3)
    expect(report.failed).toEqual({})
    expect(await hashOf(a)).toBe(sellerDocumentHash(ctx.orgA.id, '13', '012345678', key))
    // The same document written with a hyphen is the same seller; another document is another
    expect(await hashOf(b)).toBe(await hashOf(a))
    expect(await hashOf(c)).toBe(sellerDocumentHash(ctx.orgA.id, '13', '999999999', key))
    expect(await hashOf(c)).not.toBe(await hashOf(a))
    // Nothing else of the row moved, the seal included
    const after = await owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id: a } })
    expect({ ...after, sellerDocumentHash: null }).toEqual({ ...before, sellerDocumentHash: null })

    expect(await sweeper(key).pending(ctx.orgA.id)).toBe(0)
    const again = await sweeper(key).run(ctx.orgA.id)
    expect(again).toMatchObject({ scanned: 0, indexed: 0, conflicts: 0 })
    // Neither a document nor a name reached the log or the report
    expect(JSON.stringify([logged, report])).not.toMatch(/012345678|Seller/)
  })

  it('counts by the name of the key what a new key leaves to do, opens nothing to count it, and makes it again', async () => {
    const id = await makeRow(cipher, '555000111', {
      hash: sellerDocumentHash(ctx.orgA.id, '13', '555000111', key)
    })
    // The key of the index changed: the row is pending, counted with no seal opened (a sweeper whose cipher opens nothing counts it all the same)
    const blind = sweeper(nextKey, stranger)
    expect(await blind.pending(ctx.orgA.id)).toBeGreaterThanOrEqual(1)
    const report = await sweeper(nextKey).run(ctx.orgA.id)
    expect(report.failed).toEqual({})
    expect(await hashOf(id)).toBe(sellerDocumentHash(ctx.orgA.id, '13', '555000111', nextKey))
    expect(await sweeper(nextKey).pending(ctx.orgA.id)).toBe(0)
  })

  it('leaves a seal that no key opens as it was, counts it by code, and goes on with the rest', async () => {
    const lost = await makeRow(stranger, '111222333')
    const fine = await makeRow(cipher, '444555666')
    logged.length = 0
    const report = await sweeper(key).run(ctx.orgA.id)
    expect(report.failed['key_mismatch']).toBeGreaterThanOrEqual(1)
    expect(await hashOf(lost)).toBeNull()
    expect(await hashOf(fine)).toBe(sellerDocumentHash(ctx.orgA.id, '13', '444555666', key))
    expect(JSON.stringify(logged)).not.toMatch(/111222333|Seller/)
    // The failure is the job's: it fails so that the operator hears of it
    await expect(sweeper(key).reconcile(ctx.orgA.id)).rejects.toThrow(/not indexed/)
    // and a row that cannot be done keeps the index incomplete, which is what a request for a seller's data refuses on
    expect(await sweeper(key).pending(ctx.orgA.id)).toBeGreaterThanOrEqual(1)
  })

  it('marks the row it cannot read, tells the organization ONCE a day, and stops counting a row a person settled', async () => {
    // Organization B: nothing else of this suite has flagged or alerted there
    const lost = await makeRow(stranger, '121212121', { organizationId: ctx.orgB.id })
    const published = jest.spyOn(app.get(DomainEvents), 'publish')
    const alerts = (): number =>
      published.mock.calls.filter(call => call[1] === Events.FISCAL_SELLER_INDEX_UNREADABLE).length
    try {
      await expect(sweeper(key).reconcile(ctx.orgB.id)).rejects.toThrow(/not indexed/)
      // A durable mark by code: no seller, no document, no hash
      const marks = await owner.excludedSubjectSellerIndexMark.findMany({
        where: { purchaseId: lost }
      })
      expect(marks).toHaveLength(1)
      expect(marks[0]).toMatchObject({
        organizationId: ctx.orgB.id,
        failureCode: 'key_mismatch',
        settledAt: null
      })
      expect(marks[0]?.alertedOn).not.toBeNull()
      expect(JSON.stringify(marks)).not.toMatch(/121212121|s[0-9a-f]{8}:/)
      expect(alerts()).toBe(1)
      // The job is retried the same day: the claim is in the database, so there is no second alert, and no second mark. "The same day" is the
      // UTC day of the database (`now() AT TIME ZONE 'UTC'`): a run that crosses 00:00 UTC would tell once more, so the case holds only while it does not
      await expect(sweeper(key).reconcile(ctx.orgB.id)).rejects.toThrow(/not indexed/)
      expect(alerts()).toBe(1)
      expect(
        await owner.excludedSubjectSellerIndexMark.count({ where: { purchaseId: lost } })
      ).toBe(1)

      // A person settles it (the function of the application, as the api calls it): it no longer counts as pending, and the sweep goes past it
      const before = await sweeper(key).pending(ctx.orgB.id)
      await raw.query('BEGIN')
      try {
        await raw.query(`SET LOCAL ROLE ${DatabaseRoles.APP}`)
        await raw.query(
          "SELECT set_config('app.organization_ids', $1, true), set_config('app.user_id', $2, true)",
          [ctx.orgB.id, ctx.adminB.id]
        )
        const settled = await raw.query<{ changed: boolean }>(
          'SELECT fiscal_settle_unreadable_seller($1, $2, $3, $4) AS changed',
          [ctx.orgB.id, lost, key.id, 'key_lost']
        )
        expect(settled.rows[0]?.changed).toBe(true)
        await raw.query('COMMIT')
      } catch (error) {
        await raw.query('ROLLBACK').catch(() => undefined)
        throw error
      }
      expect(await sweeper(key).pending(ctx.orgB.id)).toBe(before - 1)
      await expect(sweeper(key).reconcile(ctx.orgB.id)).resolves.toBeUndefined()
      // The decision was taken under this key: after a rotation of the index key the seller is pending again and waits for a new decision
      // The decision holds under this key (the row does not count) and not under the next one (it does)
      expect(await sweeper(nextKey).pending(ctx.orgB.id)).toBeGreaterThan(
        await sweeper(key).pending(ctx.orgB.id)
      )
      const [decided] = await owner.excludedSubjectSellerIndexMark.findMany({
        where: { purchaseId: lost }
      })
      expect(decided).toMatchObject({ settledBy: ctx.adminB.id, settledKeyId: key.id })
    } finally {
      published.mockRestore()
    }
  })

  it('does not mark a row whose seal cannot be tried because the key is missing: the job stops', async () => {
    const row = await makeRow(cipher, '343434343', { organizationId: ctx.orgB.id })
    const broken = new CredentialCipher(Buffer.alloc(16))
    await expect(sweeper(key, broken).run(ctx.orgB.id)).rejects.toMatchObject({
      failure: 'key_missing'
    })
    expect(await owner.excludedSubjectSellerIndexMark.count({ where: { purchaseId: row } })).toBe(0)
  })

  it('makes each row once when two sweeps run at the same time, and stops at the cap of a run', async () => {
    const ids = await Promise.all(
      ['700000001', '700000002', '700000003'].map(n => makeRow(cipher, n))
    )
    const [first, second] = await Promise.all([
      sweeper(key).run(ctx.orgA.id),
      sweeper(key).run(ctx.orgA.id)
    ])
    for (const id of ids) expect(await hashOf(id)).not.toBeNull()
    // Every row was made by one of the two: what one lost the other won, and none was made twice
    expect(first.indexed + second.indexed).toBeGreaterThanOrEqual(3)
    await makeRow(cipher, '800000001')
    await makeRow(cipher, '800000002')
    const small = await sweeper(nextKey).run(ctx.orgA.id, { pageSize: 1, maxRows: 1 })
    expect(small).toMatchObject({ indexed: 1, truncated: true })
  })

  it('does not touch the rows of another organization', async () => {
    const other = await makeRow(cipher, '321321321', { organizationId: ctx.orgB.id })
    await sweeper(key).run(ctx.orgA.id)
    expect(await hashOf(other)).toBeNull()
    await sweeper(key).run(ctx.orgB.id)
    expect(await hashOf(other)).toBe(sellerDocumentHash(ctx.orgB.id, '13', '321321321', key))
  })

  describe('the guard and the function', () => {
    const asWorker = async (
      work: () => Promise<unknown>,
      organizationIds: string[] = [ctx.orgA.id]
    ): Promise<{ ok: unknown } | { refused: string }> => {
      await raw.query('BEGIN')
      try {
        await raw.query(`SET LOCAL ROLE ${role}`)
        await raw.query(
          "SELECT set_config('app.store_ids', $1, true), set_config('app.organization_ids', $2, true)",
          [ctx.storeA.id, organizationIds.join(',')]
        )
        return { ok: await work() }
      } catch (error) {
        return { refused: (error as Error).message }
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    }
    const refusalOf = (answer: { ok: unknown } | { refused: string }): string =>
      'refused' in answer ? answer.refused : ''
    const index = (id: string, organizationId: string, from: string | null, to: string) =>
      raw
        .query<{ changed: boolean }>(
          'SELECT fiscal_index_excluded_subject($1, $2, $3, $4) AS changed',
          [organizationId, id, from, to]
        )
        .then(result => result.rows[0]?.changed)
    const SHAPED = `s12345678:${'a'.repeat(64)}`

    it('swaps the hash by compare-and-swap, and says no when the hash it replaces is not the one stored', async () => {
      const id = await makeRow(cipher, '600000001')
      expect(
        await asWorker(() => index(id, ctx.orgA.id, SHAPED, SHAPED.replace('a', 'b')))
      ).toEqual({
        ok: false
      })
      expect(await asWorker(() => index(id, ctx.orgA.id, null, SHAPED))).toEqual({ ok: true })
      // The first was rolled back: the row is still without a hash, the function made nothing permanent
      expect(await hashOf(id)).toBeNull()
    })

    it('refuses a hash that is not the shape of one, and an organization that is not the one of the context', async () => {
      const id = await makeRow(cipher, '600000002')
      const shape = await asWorker(() => index(id, ctx.orgA.id, null, 'not-a-hash'))
      expect(refusalOf(shape)).toMatch(/needs the hash of a seller/)
      const foreign = await asWorker(() => index(id, ctx.orgA.id, null, SHAPED), [ctx.orgB.id])
      expect(refusalOf(foreign)).toMatch(/not in the context of the caller/)
    })

    it("is the worker's and nobody else's", async () => {
      const has = async (name: string): Promise<boolean> =>
        (
          await raw.query<{ allowed: boolean }>(
            `SELECT has_function_privilege($1, 'fiscal_index_excluded_subject(text, text, text, text)', 'EXECUTE') AS allowed`,
            [name]
          )
        ).rows[0]?.allowed === true
      expect(await has(DatabaseRoles.WORKER)).toBe(true)
      expect(await has(DatabaseRoles.APP)).toBe(false)
    })

    it('lets nothing else change the hash: no door, a door set by hand, both columns at once, any other column', async () => {
      const id = await makeRow(cipher, '600000003', { hash: SHAPED })
      // The owner with no door, and the application with no UPDATE at all
      await expect(
        owner.$executeRaw`UPDATE excluded_subject_purchases SET seller_document_hash = NULL WHERE id = ${id}`
      ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/)
      const byHand = await asWorker(async () => {
        await raw.query("SELECT set_config('app.fiscal_reseal', 'on', true)")
        return raw.query(
          'UPDATE excluded_subject_purchases SET seller_document_hash = NULL WHERE id = $1',
          [id]
        )
      })
      // The role that sets the name of the door by hand is still itself: it holds no UPDATE, and the guard does not let it through either
      expect(refusalOf(byHand)).toMatch(/permission denied|IMMUTABLE/)
      // The door as the owner of the functions holds it: the hash alone passes; the hash and the seal together, and any other column, do not
      await raw.query('BEGIN')
      try {
        await raw.query("SELECT set_config('app.fiscal_reseal', 'on', true)")
        const sealed = Buffer.from(
          cipher.seal({ documentNumber: 'x', name: 'y' }, excludedSubjectSellerAad(ctx.orgA.id, id))
        )
        await raw.query('SAVEPOINT one')
        await expect(
          raw.query(
            'UPDATE excluded_subject_purchases SET seller_document_hash = NULL, seller_encrypted = $2 WHERE id = $1',
            [id, sealed]
          )
        ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/)
        await raw.query('ROLLBACK TO SAVEPOINT one')
        await expect(
          raw.query('UPDATE excluded_subject_purchases SET amount_cents = 5 WHERE id = $1', [id])
        ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/)
        await raw.query('ROLLBACK TO SAVEPOINT one')
        const alone = await raw.query(
          'UPDATE excluded_subject_purchases SET seller_document_hash = NULL WHERE id = $1',
          [id]
        )
        expect(alone.rowCount).toBe(1)
      } finally {
        await raw.query('ROLLBACK')
      }
      expect(await hashOf(id)).toBe(SHAPED)
    })

    it('still lets the re-seal of a rotation change the seal alone, and leaves the hash as it was', async () => {
      const id = await makeRow(cipher, '600000004', { hash: SHAPED })
      const before = await owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id } })
      const next = Buffer.from(
        cipher.seal(
          { documentNumber: '600000004', name: 'Seller 600000004' },
          excludedSubjectSellerAad(ctx.orgA.id, id)
        )
      )
      const swapped = await asWorker(() =>
        raw
          .query<{ changed: boolean }>(
            'SELECT fiscal_reseal_excluded_subject($1, $2, $3, $4) AS changed',
            [ctx.orgA.id, id, Buffer.from(before.sellerEncrypted), next]
          )
          .then(result => result.rows[0]?.changed)
      )
      expect(swapped).toEqual({ ok: true })
      // That ran in a transaction rolled back by the helper: nothing stays, and the hash never moved
      expect(await hashOf(id)).toBe(SHAPED)
    })
  })
})
