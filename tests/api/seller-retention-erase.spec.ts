import { randomBytes, randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'
import pg from 'pg'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { sellerIndexKeyOf } from '@platform/core/compliance'
import { CredentialCipher } from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import { connectionUrls, ensureStore, type OwnerClient } from '@platform/core/database-testing'
import { FiscalDocumentKind, FiscalDocumentStatus } from '@platform/core/domain'
import { DomainEvents } from '@platform/core/event-bus'
import { sellerIndexPendingWhere } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { SellerIndexSweeper } from '../../apps/worker/src/credentials/seller-index.sweeper'
import { SellerRetentionEraser } from '../../apps/worker/src/credentials/seller-retention.eraser'
import { createDsrSellerRequest } from '../builders/dsr'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { unopenableSealed } from '../helpers/sealed-fixture'
import { onWorkerDatabase } from '../helpers/worker-db'

const INSUFFICIENT_PRIVILEGE = '42501'
const OLD = '2010-06-01'
// Relative to today, so the cases do not age out: five years ago is always inside the ten years
const THIS_YEAR = new Date().getUTCFullYear()
const RECENT = `${THIS_YEAR - 5}-06-01`

// The erasure of the seller of a purchase from an excluded subject when the retention of ALL their records ended (DSR-seller PR 3). What is proved:
// a seller whose last record is old enough goes (seal and hash together, the date set, nothing else moved, a second run does nothing); a recent
// record of the same seller (a purchase, a document, a void) holds the whole group; an open request, a document that is not final, an invalidation in
// flight and a mark each hold it; another organization's rows never move; the clock is the database's (no date is a parameter); the guard refuses
// the same change without the door, from the wrong role, in parts, and through the doors of the re-seal; the functions are the worker's; two
// erasures at once erase once; the index treats an erased row as done, not as a gap.
describe('The erasure of a seller after the retention of their purchases', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  const raw = new pg.Client({ connectionString: connectionUrls().owner })
  const madePurchases: string[] = []
  const madeDocuments: string[] = []
  const freshOrganizations: string[] = []
  let nextSequence = 0
  const indexKey = sellerIndexKeyOf({ jwtSecret: 'j'.repeat(40), sellerIndexKey: 'a'.repeat(40) })
  const logged: unknown[] = []
  const logger = {
    setContext: () => undefined,
    error: (entry: unknown) => logged.push(entry),
    info: (entry: unknown) => logged.push(entry),
    warn: (entry: unknown) => logged.push(entry)
  } as unknown as PinoLogger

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

  // One key id for the whole suite: an organization whose live hashes are under two key ids is a rotation in flight and holds every erasure
  const KEY_ID = 's1111aaaa'
  const hashOf = (keyId: string = KEY_ID): string => `${keyId}:${randomBytes(32).toString('hex')}`
  // An organization of its own for the cases that leave a row the index has not settled (the purchases are immutable: nothing is taken out)
  const freshOrganization = async (): Promise<string> => {
    const name = `${prefix}-fresh-${randomUUID().slice(0, 8)}`
    const { id } = await owner.organization.create({ data: { name, slug: name } })
    freshOrganizations.push(id)
    return id
  }
  // The same with a store, for the cases that make a document (a document belongs to a store of the organization of its purchase)
  const freshOrganizationWithStore = async (): Promise<{
    organizationId: string
    storeId: string
  }> => {
    const organizationId = await freshOrganization()
    const store = await ensureStore(
      owner,
      organizationId,
      `${prefix}-fresh-store-${randomUUID().slice(0, 8)}`
    )
    return { organizationId, storeId: store.id }
  }
  const eraser = (): SellerRetentionEraser =>
    new SellerRetentionEraser(
      app.get(PrismaService),
      app.get(JobContext),
      app.get(AuditService),
      logger
    )

  // `on` is the day of the purchase AND of its entry (created_at): the entry counts as a record, so a purchase dated long ago but entered today is not due
  async function makeRow(
    hash: string | null,
    options: { on?: string; enteredOn?: string; organizationId?: string } = {}
  ): Promise<string> {
    const id = randomUUID()
    const organizationId = options.organizationId ?? ctx.orgA.id
    const on = options.on ?? OLD
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by, created_at)
        VALUES (${id}, ${organizationId}, ${`erase-${id}`}, ${on}::date, '13', ${Buffer.concat([Buffer.from([2]), randomBytes(48)])}::bytea, ${hash}, 1000, 0, 100, '1', '2', '2', '1', 'seller-erase-suite', ${options.enteredOn ?? on}::timestamptz)
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'service', 'service', 1000 FROM header`
    madePurchases.push(id)
    return id
  }

  async function makeDocument(
    purchaseId: string,
    extra: Record<string, unknown> = {},
    dates: { issuedAt?: Date; createdAt?: Date } = {}
  ): Promise<string> {
    const id = randomUUID()
    await owner.fiscalDocument.create({
      data: {
        id,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        orderId: null,
        purchaseId,
        kind: FiscalDocumentKind.PURCHASE,
        sequenceNumber: 6_000_000 + (nextSequence += 1),
        documentType: '14',
        status: FiscalDocumentStatus.ACCEPTED,
        providerId: SIMULATOR_PROVIDER_ID,
        environment: 'sandbox',
        providerData: {},
        issuerSnapshot: {},
        linesSnapshot: { lines: [] },
        receiverEncrypted: unopenableSealed('fixture'),
        totalCents: 1000,
        taxCents: 0,
        issuedAt: dates.issuedAt ?? new Date(`${OLD}T12:00:00Z`),
        createdAt: dates.createdAt ?? new Date(`${OLD}T12:00:00Z`),
        ...extra
      }
    })
    madeDocuments.push(id)
    return id
  }

  // The tables are immutable: the owner takes what this suite made out with the guards off for this alone, documents first (they point at the purchases)
  async function removeAll(): Promise<void> {
    if (madePurchases.length === 0) return
    await raw.query('BEGIN')
    try {
      for (const table of [
        'fiscal_documents',
        'excluded_subject_purchase_lines',
        'excluded_subject_purchase_voids',
        'excluded_subject_seller_index_decisions',
        'excluded_subject_seller_index_marks',
        'excluded_subject_purchases'
      ]) {
        await raw.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`)
      }
      await raw.query('DELETE FROM fiscal_documents WHERE id = ANY($1)', [madeDocuments])
      const lines = await raw.query<{ id: string }>(
        'SELECT id FROM excluded_subject_purchase_lines WHERE purchase_id = ANY($1)',
        [madePurchases]
      )
      await raw.query('DELETE FROM excluded_subject_purchase_lines WHERE id = ANY($1)', [
        lines.rows.map(line => line.id)
      ])
      const voids = await raw.query<{ id: string }>(
        'SELECT id FROM excluded_subject_purchase_voids WHERE purchase_id = ANY($1)',
        [madePurchases]
      )
      await raw.query('DELETE FROM excluded_subject_purchase_voids WHERE id = ANY($1)', [
        voids.rows.map(row => row.id)
      ])
      const marks = await raw.query<{ purchase_id: string }>(
        'SELECT purchase_id FROM excluded_subject_seller_index_marks WHERE purchase_id = ANY($1)',
        [madePurchases]
      )
      await raw.query(
        'DELETE FROM excluded_subject_seller_index_decisions WHERE organization_id = ANY($1) AND purchase_id = ANY($2)',
        [[ctx.orgA.id, ctx.orgB.id, ...freshOrganizations], marks.rows.map(row => row.purchase_id)]
      )
      await raw.query(
        'DELETE FROM excluded_subject_seller_index_marks WHERE organization_id = ANY($1) AND purchase_id = ANY($2)',
        [[ctx.orgA.id, ctx.orgB.id, ...freshOrganizations], marks.rows.map(row => row.purchase_id)]
      )
      await raw.query('DELETE FROM excluded_subject_purchases WHERE id = ANY($1)', [madePurchases])
      for (const table of [
        'excluded_subject_purchases',
        'excluded_subject_seller_index_marks',
        'excluded_subject_seller_index_decisions',
        'excluded_subject_purchase_voids',
        'excluded_subject_purchase_lines',
        'fiscal_documents'
      ]) {
        await raw.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`)
      }
      await raw.query('COMMIT')
    } catch (error) {
      await raw.query('ROLLBACK')
      throw error
    }
  }

  // A statement as a role of the application, in the context of one organization
  async function as<T>(
    role: 'worker' | 'app',
    organizationId: string,
    work: (client: pg.Client) => Promise<T>
  ): Promise<T> {
    const client = new pg.Client({ connectionString: connectionUrls()[role] })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.organization_ids', $1, true)", [organizationId])
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      await client.end()
    }
  }
  const erase = (organizationId: string, hash: string): Promise<number> =>
    as('worker', organizationId, async client => {
      const answer = await client.query<{ n: number }>(
        'SELECT fiscal_erase_seller_after_retention($1, $2) AS n',
        [organizationId, hash]
      )
      return answer.rows[0]?.n ?? -1
    })
  const row = (id: string) => owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id } })

  it('erases the seal and the hash of every purchase of an old seller together, sets the date, moves nothing else, and a second run does nothing', async () => {
    const hash = hashOf()
    const a = await makeRow(hash)
    const b = await makeRow(hash, { on: '2011-02-01' })
    const before = await row(a)

    expect(await erase(ctx.orgA.id, hash)).toBe(2)

    const after = await row(a)
    expect(after.sellerErasedAt).not.toBeNull()
    expect(after.sellerDocumentHash).toBeNull()
    expect(after.sellerEncrypted.length).toBe(0)
    expect({
      ...after,
      sellerErasedAt: null,
      sellerDocumentHash: null,
      sellerEncrypted: null
    }).toEqual({
      ...before,
      sellerErasedAt: null,
      sellerDocumentHash: null,
      sellerEncrypted: null
    })
    expect((await row(b)).sellerErasedAt).not.toBeNull()
    // The purchase and its concept stay: only the person left
    expect(await owner.excludedSubjectPurchaseLine.count({ where: { purchaseId: a } })).toBe(1)
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
  })

  it('does not erase while the last record of the seller is within its retention (the date has a cap), and the clock is not a parameter', async () => {
    const hash = hashOf()
    const id = await makeRow(hash, { on: RECENT })
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
    // 31 December of the year of the last record plus ten years, read from the clock of the database: no signature takes a date
    const signature = await owner.$queryRaw<{ args: string }[]>`
      SELECT pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
       WHERE p.proname IN ('fiscal_erase_seller_after_retention', 'fiscal_seller_erase_due_hashes')`
    expect(signature.map(entry => entry.args).join(' ')).not.toMatch(/date|timestamp/iu)
  })

  it('holds the whole group while ANY record of the seller is recent: a recent purchase, a recent document, a recent void', async () => {
    const recentPurchase = hashOf()
    const old1 = await makeRow(recentPurchase)
    await makeRow(recentPurchase, { on: RECENT })
    expect(await erase(ctx.orgA.id, recentPurchase)).toBe(0)
    expect((await row(old1)).sellerErasedAt).toBeNull()

    const recentDocument = hashOf()
    const old2 = await makeRow(recentDocument)
    await makeDocument(old2, {}, { issuedAt: new Date(`${RECENT}T12:00:00Z`) })
    expect(await erase(ctx.orgA.id, recentDocument)).toBe(0)
    // The date of a document counts from ANY of its dates, not only from its issue
    const recentVoidDate = hashOf()
    const old3 = await makeRow(recentVoidDate)
    await makeDocument(
      old3,
      {
        status: FiscalDocumentStatus.VOIDED,
        voidReason: 'correction',
        voidedBy: 'fixture-user',
        voidedAt: new Date(`${RECENT}T12:00:00Z`)
      },
      {}
    )
    expect(await erase(ctx.orgA.id, recentVoidDate)).toBe(0)

    const recentVoid = hashOf()
    const old4 = await makeRow(recentVoid)
    await owner.$executeRaw`
      INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by, voided_at)
      VALUES (${randomUUID()}, ${ctx.orgA.id}, ${old4}, 'correction', 'fixture-user', ${RECENT}::timestamptz)`
    expect(await erase(ctx.orgA.id, recentVoid)).toBe(0)
  })

  // A purchase dated long ago but entered recently is a recent record: the retention counts from the entry too
  it('holds a seller whose purchase is old but was entered recently', async () => {
    const hash = hashOf()
    const id = await makeRow(hash, { on: OLD, enteredOn: RECENT })
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  it('holds the seller while a request for their data is open, and lets go when it closes', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    for (const status of ['pending_verification', 'in_progress', 'manual_review']) {
      const request = await createDsrSellerRequest(owner, {
        organizationId: ctx.orgA.id,
        status
      })
      await owner.dataSubjectRequest.update({
        where: { id: request.id },
        data: { sellerDocumentHash: hash }
      })
      expect(await erase(ctx.orgA.id, hash)).toBe(0)
      await owner.dataSubjectRequest.update({
        where: { id: request.id },
        data: { status: 'completed' }
      })
    }
    expect((await row(id)).sellerErasedAt).toBeNull()
    expect(await erase(ctx.orgA.id, hash)).toBe(1)
  })

  it.each([
    ['draft', { status: FiscalDocumentStatus.DRAFT }],
    ['queued', { status: FiscalDocumentStatus.QUEUED }],
    ['submitted', { status: FiscalDocumentStatus.SUBMITTED }],
    ['rejected (it can be queued again)', { status: FiscalDocumentStatus.REJECTED }],
    ['accepted with an invalidation claimed', { voidClaimKey: 'claim' }],
    [
      'accepted with an invalidation event in flight',
      { voidEventCode: randomUUID(), voidEventAt: new Date(`${OLD}T12:00:00Z`) }
    ]
  ])('holds the seller while a document is %s', async (_name, extra) => {
    const hash = hashOf()
    const id = await makeRow(hash)
    await makeDocument(id, extra, {})
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  it('erases a seller whose documents are final (accepted with nothing in flight, or voided)', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    await makeDocument(id, {})
    const other = await makeRow(hash)
    await makeDocument(other, {
      status: FiscalDocumentStatus.VOIDED,
      voidReason: 'correction',
      voidedBy: 'fixture-user',
      voidedAt: new Date(`${OLD}T12:00:00Z`)
    })
    expect(await erase(ctx.orgA.id, hash)).toBe(2)
  })

  it('holds a seller one of whose purchases has a mark of an unreadable seal', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    await owner.$executeRaw`
      INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
      VALUES (${ctx.orgA.id}, ${id}, 'seller_unreadable')`
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  it('never touches another organization with the same hash, and refuses an organization that is not in the context', async () => {
    const hash = hashOf()
    const mine = await makeRow(hash)
    const theirs = await makeRow(hash, { organizationId: ctx.orgB.id })
    // The context says A and the call names B: refused by the function, nothing moves
    await expect(
      as('worker', ctx.orgA.id, client =>
        client.query('SELECT fiscal_erase_seller_after_retention($1, $2)', [ctx.orgB.id, hash])
      )
    ).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
    expect(await erase(ctx.orgA.id, hash)).toBe(1)
    expect((await row(mine)).sellerErasedAt).not.toBeNull()
    expect((await row(theirs)).sellerErasedAt).toBeNull()
    expect((await row(theirs)).sellerDocumentHash).toBe(hash)
  })

  it('does not erase a row with no hash (the index has not made it yet) and refuses a value that is not a hash', async () => {
    const organizationId = await freshOrganization()
    const id = await makeRow(null, { organizationId })
    await expect(erase(organizationId, 'not-a-hash')).rejects.toMatchObject({ code: '23514' })
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  it('does not erase a row with no hash even when asked for a valid one, and the rule is 31 December of the year of the last record plus ten years', async () => {
    const organizationId = await freshOrganization()
    const nullRow = await makeRow(null, { organizationId, on: OLD })
    // No row has this hash: nothing is found, nothing is erased, and the row with no hash stays
    expect(await erase(organizationId, hashOf())).toBe(0)
    expect((await row(nullRow)).sellerErasedAt).toBeNull()
    // Both sides of the cut-off: a record of ten years ago still has this year to run; one of eleven years ago ended on 31 December of last year
    const held = hashOf()
    const heldId = await makeRow(held, {
      organizationId: ctx.orgA.id,
      on: `${THIS_YEAR - 10}-01-01`,
      enteredOn: `${THIS_YEAR - 10}-01-01`
    })
    const due = hashOf()
    const dueId = await makeRow(due, {
      organizationId: ctx.orgA.id,
      on: `${THIS_YEAR - 11}-12-31`,
      enteredOn: `${THIS_YEAR - 11}-12-31`
    })
    expect(await erase(ctx.orgA.id, held)).toBe(0)
    expect(await erase(ctx.orgA.id, due)).toBe(1)
    expect((await row(heldId)).sellerErasedAt).toBeNull()
    expect((await row(dueId)).sellerErasedAt).not.toBeNull()
  })

  it('does not list a hash whose purchase is old but was entered recently, and lists one whose records are all old', async () => {
    const organizationId = await freshOrganization()
    const recentEntry = hashOf()
    await makeRow(recentEntry, { organizationId, on: OLD, enteredOn: RECENT })
    const allOld = hashOf()
    await makeRow(allOld, { organizationId })
    const listed = await as('worker', organizationId, client =>
      client.query<{ fiscal_seller_erase_due_hashes: string }>(
        'SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)',
        [organizationId]
      )
    )
    expect(listed.rows.map(entry => entry.fiscal_seller_erase_due_hashes)).toEqual([allOld])
  })

  // The list is the function of the worker, and the context of the caller is what says which organization it may ask about: a name outside it, or no
  // name at all, is refused by the function itself (the message says so: a lost EXECUTE grant would also answer 42501), and the organization that is in
  // the context is answered (a hash is the blind index of a seller, never to be listed for another organization)
  it.each([
    ['an organization that is not in the context', (other: string) => other],
    ['no organization at all', () => null]
  ] as const)('refuses to list the due hashes of %s', async (_label, pick) => {
    await makeRow(hashOf(), { organizationId: ctx.orgB.id })
    const refused = await as('worker', ctx.orgA.id, client =>
      client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1::text, NULL, 10)', [
        pick(ctx.orgB.id)
      ])
    ).then(
      () => null,
      (error: unknown) => error as { code?: string; message?: string }
    )
    expect(refused?.code).toBe(INSUFFICIENT_PRIVILEGE)
    expect(refused?.message).toMatch(/not in the context of the caller/u)
    const own = await as('worker', ctx.orgA.id, client =>
      client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)', [ctx.orgA.id])
    )
    expect(own.rows).toBeDefined()
  })

  // A page is 1 to 1000 hashes: any other size is refused with its own code, so a caller that asks for everything cannot read the whole index at once
  it.each([[1], [1000]] as const)(
    'answers a page of %s hashes, the edge of the range',
    async limit => {
      const listed = await as('worker', ctx.orgA.id, client =>
        client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, $2::integer)', [
          ctx.orgA.id,
          limit
        ])
      )
      expect(listed.rows.length).toBeLessThanOrEqual(limit)
    }
  )
  it.each([[0], [-1], [1001], [null]] as const)(
    'refuses a page of %s hashes (invalid_parameter_value)',
    async limit => {
      await expect(
        as('worker', ctx.orgA.id, client =>
          client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, $2::integer)', [
            ctx.orgA.id,
            limit
          ])
        )
      ).rejects.toMatchObject({ code: '22023' })
    }
  )

  it('does not list a hash held by an open request (by hash or by the purchases it names) or by a document that is not final', async () => {
    const { organizationId, storeId } = await freshOrganizationWithStore()
    const free = hashOf()
    await makeRow(free, { organizationId })
    const byHash = hashOf()
    await makeRow(byHash, { organizationId })
    const request = await createDsrSellerRequest(owner, { organizationId, status: 'in_progress' })
    await owner.dataSubjectRequest.update({
      where: { id: request.id },
      data: { sellerDocumentHash: byHash }
    })
    const byPurchase = hashOf()
    const namedId = await makeRow(byPurchase, { organizationId })
    await createDsrSellerRequest(owner, {
      organizationId,
      status: 'manual_review',
      purchaseIds: [namedId]
    })
    const withDocument = hashOf()
    const documentedId = await makeRow(withDocument, { organizationId })
    await makeDocument(
      documentedId,
      { organizationId, storeId, status: FiscalDocumentStatus.QUEUED },
      {}
    )
    const listed = await as('worker', organizationId, client =>
      client.query<{ fiscal_seller_erase_due_hashes: string }>(
        'SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)',
        [organizationId]
      )
    )
    expect(listed.rows.map(entry => entry.fiscal_seller_erase_due_hashes)).toEqual([free])
  })

  it('holds a seller whose purchase is recent even when it was entered long ago', async () => {
    const hash = hashOf()
    const id = await makeRow(hash, { on: RECENT, enteredOn: OLD })
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  // The guard with its door OPEN and the triggers ON: each condition of the one change it lets through is what refuses the others
  it('lets the open door through for the exact change only: not in the future, not from an erased row, not with a hash, not with a seal, not from a row with no hash', async () => {
    const organizationId = await freshOrganization()
    const live = await makeRow(hashOf())
    const noHash = await makeRow(null, { organizationId })
    const erasedHash = hashOf()
    const erasedId = await makeRow(erasedHash)
    expect(await erase(ctx.orgA.id, erasedHash)).toBe(1)
    // Cut to the millisecond like the column: a microsecond that rounds up would be a moment in the future for the guard
    const now = "date_trunc('milliseconds', now() AT TIME ZONE 'UTC')"
    const empty = "decode('', 'hex')"
    const refused = async (set: string, id: string): Promise<void> => {
      await raw.query('BEGIN')
      try {
        await raw.query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
        await expect(
          raw.query(`UPDATE excluded_subject_purchases SET ${set} WHERE id = $1`, [id])
        ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
      } finally {
        await raw.query('ROLLBACK')
      }
    }
    await refused(
      `seller_encrypted = ${empty}, seller_document_hash = NULL, seller_erased_at = ${now} + interval '1 day'`,
      live
    )
    await refused(`seller_document_hash = NULL, seller_erased_at = ${now}`, live)
    await refused(`seller_encrypted = ${empty}, seller_erased_at = ${now}`, live)
    await refused(`seller_encrypted = ${empty}, seller_erased_at = ${now}`, noHash)
    await refused(`seller_erased_at = ${now} - interval '1 hour'`, erasedId)
    // The control: the same door lets the exact change through (rolled back here)
    await raw.query('BEGIN')
    try {
      await raw.query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
      const done = await raw.query(
        `UPDATE excluded_subject_purchases SET seller_encrypted = ${empty}, seller_document_hash = NULL, seller_erased_at = ${now} WHERE id = $1`,
        [live]
      )
      expect(done.rowCount).toBe(1)
    } finally {
      await raw.query('ROLLBACK')
    }
  })

  // The erasure is the three changes TOGETHER and nothing else: any other column of the row that moves in the same statement, with the door open, is
  // refused. Without this the tuple that surrounds the two doors could stop comparing a column and an erasure could carry a change of the amount or the date
  it('lets the same erasure through when no other column moves (the control of the cases below)', async () => {
    const live = await makeRow(hashOf())
    const now = "date_trunc('milliseconds', now() AT TIME ZONE 'UTC')"
    await raw.query('BEGIN')
    try {
      await raw.query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
      const done = await raw.query(
        `UPDATE excluded_subject_purchases SET seller_encrypted = decode('', 'hex'), seller_document_hash = NULL, seller_erased_at = ${now} WHERE id = $1`,
        [live]
      )
      expect(done.rowCount).toBe(1)
    } finally {
      await raw.query('ROLLBACK')
    }
  })

  const refusedWithTheErasure = async (change: string): Promise<void> => {
    const live = await makeRow(hashOf())
    const now = "date_trunc('milliseconds', now() AT TIME ZONE 'UTC')"
    await raw.query('BEGIN')
    try {
      await raw.query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
      await expect(
        raw.query(
          `UPDATE excluded_subject_purchases SET seller_encrypted = decode('', 'hex'), seller_document_hash = NULL, seller_erased_at = ${now}, ${change} WHERE id = $1`,
          [live]
        )
      ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
    } finally {
      await raw.query('ROLLBACK')
    }
    const kept = await row(live)
    expect(kept.sellerErasedAt).toBeNull()
    expect(kept.sellerDocumentHash).not.toBeNull()
  }

  it.each([
    ['client_key', "client_key = 'moved'"],
    ['purchased_on', 'purchased_on = purchased_on + 1'],
    ['seller_document_type', "seller_document_type = '99'"],
    ['document_series', "document_series = 'moved'"],
    ['generation_code', "generation_code = 'moved'"],
    ['amount_cents', 'amount_cents = amount_cents + 1'],
    ['vat_withheld_cents', 'vat_withheld_cents = vat_withheld_cents + 1'],
    ['income_tax_withheld_cents', 'income_tax_withheld_cents = income_tax_withheld_cents + 1'],
    ['operation_type', "operation_type = '99'"],
    ['expense_class', "expense_class = '99'"],
    ['sector', "sector = 'moved'"],
    ['cost_type', "cost_type = 'moved'"],
    ['created_by', "created_by = 'moved'"],
    ['created_at', "created_at = created_at + interval '1 second'"]
  ] as const)(
    'refuses an erasure that also changes %s in the same statement',
    async (_column, change) => {
      await refusedWithTheErasure(change)
    }
  )

  // The two columns that tie the purchase to its concepts are refused twice: by the tuple of the guard of the purchase and, if that tuple stopped
  // comparing them, by the guard of the concepts (trg_excluded_subject_purchase_lines_immutable, the function forbid_excluded_subject_purchase_change):
  // the foreign keys that cascade a new id or organization into the lines update them, and that update is refused with the same message. A mutant that
  // makes the tuple blind (comparing NEW with itself) therefore survives on these two and falls on the other fourteen. The same trigger of the
  // concepts is proved for the delete of a concept in excluded-subject-purchases.spec.ts ('never changes or deletes a purchase or its concepts').
  it.each([
    ['id', "id = 'moved'"],
    ['organization_id', "organization_id = 'moved'"]
  ] as const)(
    'refuses an erasure that also changes %s in the same statement (the purchase and its concepts both refuse)',
    async (_column, change) => {
      await refusedWithTheErasure(change)
    }
  )

  it('opens the door only for the owner of the erasure function, never for a role that sets the name of the door by hand', async () => {
    const asked = (client: pg.Client): Promise<boolean> =>
      client
        .query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
        .then(() =>
          client.query<{ open: boolean }>('SELECT fiscal_seller_erase_door_open() AS open')
        )
        .then(answer => answer.rows[0]?.open ?? false)
    expect(await as('worker', ctx.orgA.id, asked)).toBe(false)
    expect(await as('app', ctx.orgA.id, asked)).toBe(false)
    await raw.query('BEGIN')
    try {
      expect(await asked(raw)).toBe(true)
    } finally {
      await raw.query('ROLLBACK')
    }
  })

  it('holds the seller for the creation date of a document alone, the other dates being old', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    await makeDocument(id, {}, { createdAt: new Date(`${RECENT}T12:00:00Z`) })
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    expect((await row(id)).sellerErasedAt).toBeNull()
  })

  // The same person can be spread over several hashes (a rotation of the key) or over a purchase the sweep has not indexed: the records of one hash
  // would then say the retention ended while another purchase of the seller says it did not. Nothing is erased, and nothing is listed, meanwhile.
  it('holds every erasure of an organization while a live purchase has no hash and no mark (the sweep has not indexed it)', async () => {
    const organizationId = await freshOrganization()
    const hash = hashOf()
    const old = await makeRow(hash, { organizationId })
    const unindexed = await makeRow(null, { organizationId, on: RECENT })
    expect(await erase(organizationId, hash)).toBe(0)
    const listed = await as('worker', organizationId, client =>
      client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)', [organizationId])
    )
    expect(listed.rows).toHaveLength(0)
    expect((await row(old)).sellerErasedAt).toBeNull()
    // A mark settles the row (an unreadable seal is a decision of Step 7.2, not a purchase waiting for the sweep): the others are decided again
    await owner.$executeRaw`
      INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
      VALUES (${organizationId}, ${unindexed}, 'seller_unreadable')`
    expect(await erase(organizationId, hash)).toBe(1)
  })

  it('holds every erasure of an organization while its live hashes are under more than one key id (a rotation in flight)', async () => {
    const organizationId = await freshOrganization()
    const oldKey = hashOf('s2222bbbb')
    const old = await makeRow(oldKey, { organizationId })
    await makeRow(hashOf('s3333cccc'), { organizationId, on: RECENT })
    expect(await erase(organizationId, oldKey)).toBe(0)
    const listed = await as('worker', organizationId, client =>
      client.query('SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)', [organizationId])
    )
    expect(listed.rows).toHaveLength(0)
    expect((await row(old)).sellerErasedAt).toBeNull()
  })

  it('holds the seller while an open request names one of their purchases, even when the request holds another hash', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    const request = await createDsrSellerRequest(owner, {
      organizationId: ctx.orgA.id,
      status: 'in_progress',
      purchaseIds: [id]
    })
    expect(await erase(ctx.orgA.id, hash)).toBe(0)
    await owner.dataSubjectRequest.update({
      where: { id: request.id },
      data: { status: 'completed' }
    })
    expect(await erase(ctx.orgA.id, hash)).toBe(1)
  })

  it('does not list a hash something holds, so held sellers cannot fill the page and starve the ones after them', async () => {
    const organizationId = await freshOrganization()
    const held = hashOf()
    const free = hashOf()
    const markedId = await makeRow(held, { organizationId })
    await owner.$executeRaw`
      INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code)
      VALUES (${organizationId}, ${markedId}, 'seller_unreadable')`
    await makeRow(free, { organizationId })
    const listed = await as('worker', organizationId, client =>
      client.query<{ fiscal_seller_erase_due_hashes: string }>(
        'SELECT * FROM fiscal_seller_erase_due_hashes($1, NULL, 10)',
        [organizationId]
      )
    )
    expect(listed.rows.map(entry => entry.fiscal_seller_erase_due_hashes)).toEqual([free])
  })

  it('refuses the same change without the door, from the wrong role, in parts, and through the doors of the re-seal', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    const empty = Buffer.alloc(0)
    // The owner with no door, the three changes together
    await expect(
      raw.query(
        `UPDATE excluded_subject_purchases SET seller_encrypted = $2, seller_document_hash = NULL, seller_erased_at = now() WHERE id = $1`,
        [id, empty]
      )
    ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
    // The worker that sets the name of the door by hand: the function that owns the door is not the worker
    await expect(
      as('worker', ctx.orgA.id, async client => {
        await client.query("SELECT set_config('app.fiscal_seller_erase', 'on', true)")
        await client.query(
          `UPDATE excluded_subject_purchases SET seller_encrypted = $2, seller_document_hash = NULL, seller_erased_at = now() WHERE id = $1`,
          [id, empty]
        )
      })
    ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE|permission denied/u)
    // The door of the re-seal cannot set the date (open for real, in a transaction: the guard is what refuses, nothing else is in the way)
    await raw.query('BEGIN')
    try {
      await raw.query("SELECT set_config('app.fiscal_reseal', 'on', true)")
      await expect(
        raw.query('UPDATE excluded_subject_purchases SET seller_erased_at = now() WHERE id = $1', [
          id
        ])
      ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
    } finally {
      await raw.query('ROLLBACK')
    }
    expect((await row(id)).sellerErasedAt).toBeNull()
    // The pair is held by a CHECK even for the owner with the guards off: a date with a seal, a seal with no date, a date with a hash
    // In a transaction that is rolled back: the guard of the shared table is never off for another suite
    await raw.query('BEGIN')
    await raw.query('ALTER TABLE excluded_subject_purchases DISABLE TRIGGER USER')
    try {
      await raw.query('SAVEPOINT first')
      await expect(
        raw.query('UPDATE excluded_subject_purchases SET seller_erased_at = now() WHERE id = $1', [
          id
        ])
      ).rejects.toThrow(/chk_excluded_subject_purchases_seller_erased/u)
      await raw.query('ROLLBACK TO SAVEPOINT first')
      // An empty seal with no date: refused by the pair and by the shape of the seal
      await expect(
        raw.query('UPDATE excluded_subject_purchases SET seller_encrypted = $2 WHERE id = $1', [
          id,
          empty
        ])
      ).rejects.toThrow(/chk_excluded_subject_purchases_seller/u)
    } finally {
      await raw.query('ROLLBACK')
    }
    // An erased row does not change any more, and is never deleted
    expect(await erase(ctx.orgA.id, hash)).toBe(1)
    await expect(
      raw.query('UPDATE excluded_subject_purchases SET seller_erased_at = NULL WHERE id = $1', [id])
    ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
    await expect(
      raw.query('DELETE FROM excluded_subject_purchases WHERE id = $1', [id])
    ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/u)
  })

  it('is the worker function only: the application role cannot call either one', async () => {
    for (const call of [
      "SELECT fiscal_erase_seller_after_retention('x', 's00000000:' || repeat('0', 64))",
      "SELECT fiscal_seller_erase_due_hashes('x', NULL, 10)"
    ]) {
      await expect(as('app', ctx.orgA.id, client => client.query(call))).rejects.toMatchObject({
        code: INSUFFICIENT_PRIVILEGE
      })
    }
  })

  // The rows are held BEFORE the documents are read: a document being made for a purchase (uncommitted, so the erasure cannot see it) takes a share of
  // the row, the erasure waits for it and then SEES the document. Without the hold it would erase and the document would be born for an erased seller.
  it('waits for a document in flight on one of the purchases and then holds the seller', async () => {
    const hash = hashOf()
    const id = await makeRow(hash)
    const maker = new pg.Client({ connectionString: connectionUrls().owner })
    await maker.connect()
    const documentId = randomUUID()
    madeDocuments.push(documentId)
    try {
      await maker.query('BEGIN')
      await maker.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, purchase_id, kind, sequence_number, document_type, status, provider_id, environment, provider_data, issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, issued_at, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, '14', 'queued', $7, 'sandbox', '{}', '{}', '{"lines":[]}', $8, 1000, 0, $9, $9, $9)`,
        [
          documentId,
          ctx.orgA.id,
          ctx.storeA.id,
          id,
          FiscalDocumentKind.PURCHASE,
          6_500_000 + (nextSequence += 1),
          SIMULATOR_PROVIDER_ID,
          unopenableSealed('fixture'),
          `${OLD}T12:00:00Z`
        ]
      )
      let settled = false
      const erasing = erase(ctx.orgA.id, hash).then(result => {
        settled = true
        return result
      })
      await new Promise(resolve => {
        setTimeout(resolve, 600)
      })
      // Still waiting for the row the document holds
      expect(settled).toBe(false)
      await maker.query('COMMIT')
      expect(await erasing).toBe(0)
      expect((await row(id)).sellerErasedAt).toBeNull()
    } finally {
      await maker.query('ROLLBACK').catch(() => undefined)
      await maker.end()
    }
  })

  it('two erasures at the same time erase once', async () => {
    const hash = hashOf()
    await makeRow(hash)
    await makeRow(hash)
    const [first, second] = await Promise.all([erase(ctx.orgA.id, hash), erase(ctx.orgA.id, hash)])
    expect(first + second).toBe(2)
    expect(Math.min(first, second)).toBe(0)
  })

  it('the nightly run lists the due sellers, erases them, counts what is held, audits counts only and leaves an erased row out of the gaps of the index', async () => {
    const { organizationId, storeId } = await freshOrganizationWithStore()
    const due = hashOf()
    const held = hashOf()
    const dueId = await makeRow(due, { organizationId })
    // An old purchase with a recent document: the list (the purchases alone) names the hash, the function holds it by the date of the document
    const heldId = await makeRow(held, { organizationId })
    await makeDocument(
      heldId,
      { organizationId, storeId },
      { issuedAt: new Date(`${RECENT}T12:00:00Z`) }
    )
    const gapsBefore = await owner.excludedSubjectPurchase.count({
      where: sellerIndexPendingWhere(organizationId, indexKey.id)
    })

    const report = await eraser().run(organizationId, { pageSize: 1 })

    expect(report).toEqual({
      considered: 2,
      erasedSellers: 1,
      erasedRows: 1,
      held: 1,
      lockGaveUp: 0,
      failed: 0,
      truncated: false
    })
    expect((await row(dueId)).sellerErasedAt).not.toBeNull()
    expect((await row(heldId)).sellerErasedAt).toBeNull()
    // Erased rows have no hash and never will: they leave the list of what the index still has to do (they were pending, with the hash of no key)
    expect(
      await owner.excludedSubjectPurchase.count({
        where: sellerIndexPendingWhere(organizationId, indexKey.id)
      })
    ).toBe(gapsBefore - report.erasedRows)
    // The entry names the organization and counts: never a seller, never a hash
    const [entry] = await waitForAuditEntries(owner, {
      action: AuditAction.DSR_SELLER_ERASED,
      resourceId: organizationId
    })
    expect(entry).toMatchObject({ organizationId, metadata: { sellers: 1, purchases: 1 } })
    expect(JSON.stringify([logged, report])).not.toMatch(/s[0-9a-f]{8}:[0-9a-f]{64}/u)
    // A second run erases nothing more, and the held one is still held
    expect(await eraser().run(organizationId)).toMatchObject({ erasedRows: 0, held: 1 })
  })

  // As a report of an organization reads the audit: by its organization_id, which the policy of the table does not require
  const erasedEntries = (organizationId: string): Promise<{ metadata: unknown }[]> =>
    owner.auditLog.findMany({
      where: { organizationId, action: AuditAction.DSR_SELLER_ERASED },
      select: { metadata: true }
    })

  it('leaves one record per seller in the audit of the organization', async () => {
    const organizationId = await freshOrganization()
    const twice = hashOf()
    await makeRow(twice, { organizationId })
    await makeRow(twice, { organizationId })
    await makeRow(hashOf(), { organizationId })

    await eraser().run(organizationId)

    const entries = await owner.auditLog.findMany({
      where: { organizationId, action: AuditAction.DSR_SELLER_ERASED },
      select: { storeId: true, userId: true, resourceId: true, metadata: true }
    })
    const system = { storeId: null, userId: null, resourceId: organizationId }
    expect(entries).toHaveLength(2)
    expect(entries).toEqual(
      expect.arrayContaining([
        { ...system, metadata: { sellers: 1, purchases: 2 } },
        { ...system, metadata: { sellers: 1, purchases: 1 } }
      ])
    )
  })

  // A process that is killed runs no `finally`: the second erasure of the run never answers, so nothing after the first commit happens
  it('keeps the record of each erasure that committed when the process dies between two sellers, and a second run adds only the rest', async () => {
    const organizationId = await freshOrganization()
    for (let seller = 0; seller < 3; seller += 1) await makeRow(hashOf(), { organizationId })
    const real = app.get(JobContext)
    let units = 0
    let died: () => void = () => undefined
    const death = new Promise<void>(resolve => (died = resolve))
    const dying = {
      inOrganization: <T>(...args: Parameters<JobContext['inOrganization']>): Promise<T> => {
        units += 1
        // 1: the page, 2: the first seller, 3: the second one
        if (units < 3) return real.inOrganization(...args) as Promise<T>
        died()
        return new Promise<T>(() => undefined)
      }
    } as unknown as JobContext

    const killed = new SellerRetentionEraser(
      app.get(PrismaService),
      dying,
      app.get(AuditService),
      logger
    ).run(organizationId)
    // A run that ends before the death point says why, instead of a timeout
    await Promise.race([
      death,
      killed.then(report => Promise.reject(new Error(`the run ended: ${JSON.stringify(report)}`)))
    ])

    expect((await erasedEntries(organizationId)).map(entry => entry.metadata)).toEqual([
      { sellers: 1, purchases: 1 }
    ])

    expect(await eraser().run(organizationId)).toMatchObject({ erasedSellers: 2, failed: 0 })
    await eraser().run(organizationId)
    expect((await erasedEntries(organizationId)).map(entry => entry.metadata)).toEqual(
      Array.from({ length: 3 }, () => ({ sellers: 1, purchases: 1 }))
    )
  })

  it('does not erase a seller whose record cannot be written: the two commit together or not at all, and a run of failures stops the organization', async () => {
    const organizationId = await freshOrganization()
    const id = await makeRow(hashOf(), { organizationId })
    await makeRow(hashOf(), { organizationId })
    await makeRow(hashOf(), { organizationId })
    await makeRow(hashOf(), { organizationId })
    const name = `refuse_audit_${randomBytes(6).toString('hex')}`
    try {
      await raw.query(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
      )
      await raw.query(
        `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.resource_id = '${organizationId}') EXECUTE FUNCTION ${name}()`
      )
      expect(await eraser().run(organizationId)).toMatchObject({
        erasedSellers: 0,
        erasedRows: 0,
        considered: 3,
        failed: 3,
        truncated: true
      })
      expect((await row(id)).sellerErasedAt).toBeNull()
      expect(await erasedEntries(organizationId)).toEqual([])
    } finally {
      await raw.query(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`)
      await raw.query(`DROP FUNCTION IF EXISTS ${name}()`)
    }
    expect(await eraser().run(organizationId)).toMatchObject({ erasedSellers: 4, failed: 0 })
    expect(await erasedEntries(organizationId)).toHaveLength(4)
  })

  // The job of one organization (the reconcile of the index) is what runs the erasure in production: without the call nothing would be erased
  describe('the reconcile of the index runs the erasure', () => {
    const sweeper = (erasing: SellerRetentionEraser): SellerIndexSweeper =>
      new SellerIndexSweeper(
        app.get(PrismaService),
        app.get(JobContext),
        new CredentialCipher(randomBytes(32)),
        app.get(DomainEvents),
        erasing,
        indexKey,
        logger
      )

    it('erases a seller whose retention ended', async () => {
      const organizationId = await freshOrganization()
      const id = await makeRow(hashOf(indexKey.id), { organizationId })
      await sweeper(eraser()).reconcile(organizationId)
      expect((await row(id)).sellerErasedAt).not.toBeNull()
    })

    it('runs even when the erasure fails, and says so at the end (neither job hides the other)', async () => {
      const organizationId = await freshOrganization()
      const id = await makeRow(hashOf(indexKey.id), { organizationId })
      const failing = {
        run: () => Promise.reject(new Error('the erasure is down'))
      } as unknown as SellerRetentionEraser
      await expect(sweeper(failing).reconcile(organizationId)).rejects.toThrow(
        /erasures of sellers failed/u
      )
      expect((await row(id)).sellerErasedAt).toBeNull()
    })
  })
})
