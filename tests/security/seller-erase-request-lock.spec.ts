import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'

import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'

// The opening of a request for the data of a seller (the api) and the erasure of that seller after the retention (the worker) must not interleave.
// The api takes the advisory lock `${organization}:dsr_seller_request` (lockScope, hashtextextended(scope, 0)), reads the purchases of the hash, checks
// that no request is open and inserts the request. The erasure function took the row locks of the purchases and looked for an open request, but never
// took that lock: the api only READS the purchases, so nothing made the erasure wait, and it could erase the seller of a request that was being written
// (the request then lived on purchases whose seller was gone). The function now takes the same lock BEFORE it holds the rows, so it waits for the
// request to commit and then sees it. Two raw connections, no helper that serializes them: the interleaving is the case.

const urls = connectionUrls()
const WAIT_MS = 600

interface Seller {
  organizationId: string
  hash: string
  purchaseId: string
}

describe('the erasure of a seller waits for the opening of a request for that seller', () => {
  const prefix = newRunPrefix()
  const clients: pg.Client[] = []
  const made: { purchases: string[]; lines: string[]; organizations: string[] } = {
    purchases: [],
    lines: [],
    organizations: []
  }
  let owner: OwnerClient
  let raw: pg.Client

  const connect = async (url: string): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    owner = ownerClient()
    raw = await connect(urls.owner)
  })
  afterAll(async () => {
    await Promise.all(clients.map(client => client.end().catch(() => undefined)))
    // The purchases are immutable and an erased one is never deleted, so the guards of the two tables are off for this transaction ALONE and on again
    // before it ends; what the run made goes before cleanUp, which would otherwise find the organization held by them (and a purchase erased by this
    // file would be an "erased seller of another suite" for rollback-idempotency)
    const sweep = new pg.Client({ connectionString: urls.owner })
    await sweep.connect()
    try {
      await sweep.query('BEGIN')
      await sweep.query('ALTER TABLE excluded_subject_purchase_lines DISABLE TRIGGER USER')
      await sweep.query('ALTER TABLE excluded_subject_purchases DISABLE TRIGGER USER')
      await sweep.query('DELETE FROM data_subject_requests WHERE organization_id = ANY($1)', [
        made.organizations
      ])
      await sweep.query('DELETE FROM excluded_subject_purchase_lines WHERE id = ANY($1)', [
        made.lines
      ])
      await sweep.query('DELETE FROM excluded_subject_purchases WHERE id = ANY($1)', [
        made.purchases
      ])
      await sweep.query('ALTER TABLE excluded_subject_purchases ENABLE TRIGGER USER')
      await sweep.query('ALTER TABLE excluded_subject_purchase_lines ENABLE TRIGGER USER')
      await sweep.query('COMMIT')
    } catch (error) {
      await sweep.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      await sweep.end()
    }
    await cleanUp(owner, prefix)
    await owner.$disconnect()
  })

  // One organization with ONE purchase whose retention ended long ago (the only record of the seller is from 2015), so the erasure is due
  async function dueSeller(): Promise<Seller> {
    const organizationId = `org-${randomUUID()}`
    const hash = `s1111aaaa:${randomBytes(32).toString('hex')}`
    const purchaseId = randomUUID()
    const lineId = randomUUID()
    await raw.query(
      `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, 'fixture', $2, now() AT TIME ZONE 'UTC')`,
      [organizationId, `${prefix}-${organizationId.slice(4, 12)}`]
    )
    await raw.query(
      `WITH h AS (
         INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash,
            amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by, created_at)
         VALUES ($1, $2, $3, '2015-12-31', '13', $4, $5, 1000, 0, 100, '1', '2', '2', '1', 'fixture', '2015-12-31')
         RETURNING id, organization_id)
       INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
       SELECT $6, organization_id, id, 1, 'service', 'service', 1000 FROM h`,
      [
        purchaseId,
        organizationId,
        `key-${purchaseId}`,
        Buffer.concat([Buffer.from([1]), randomBytes(48)]),
        hash,
        lineId
      ]
    )
    made.purchases.push(purchaseId)
    made.lines.push(lineId)
    made.organizations.push(organizationId)
    return { organizationId, hash, purchaseId }
  }

  const inContext = async (client: pg.Client, organizationId: string): Promise<void> => {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.organization_ids', $1, true)", [organizationId])
  }

  const erased = async (purchaseId: string): Promise<boolean> =>
    (
      await raw.query<{ erased: boolean }>(
        'SELECT seller_erased_at IS NOT NULL AS erased FROM excluded_subject_purchases WHERE id = $1',
        [purchaseId]
      )
    ).rows[0]?.erased === true

  // The api, up to the point where it holds the lock and has read what the request will name
  async function apiHoldsTheLock(seller: Seller): Promise<{ api: pg.Client; found: string[] }> {
    const api = await connect(urls.app)
    await inContext(api, seller.organizationId)
    await api.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `${seller.organizationId}:dsr_seller_request`
    ])
    const { rows } = await api.query<{ id: string }>(
      'SELECT id FROM excluded_subject_purchases WHERE organization_id = $1 AND seller_document_hash = $2 ORDER BY id',
      [seller.organizationId, seller.hash]
    )
    return { api, found: rows.map(row => row.id) }
  }

  const openTheRequest = (api: pg.Client, seller: Seller, purchaseIds: string[]) =>
    api.query(
      `INSERT INTO data_subject_requests (id, organization_id, type, status, subject_type, requested_by, requested_at, verified_at, deadline_at,
          seller_document_hash, seller_purchase_ids)
       VALUES ($1, $2, 'excluded_subject_seller', 'manual_review', 'excluded_subject_seller', 'fixture', now() AT TIME ZONE 'UTC',
          now() AT TIME ZONE 'UTC', (now() AT TIME ZONE 'UTC') + interval '30 days', $3, $4)`,
      [randomUUID(), seller.organizationId, seller.hash, purchaseIds]
    )

  // The worker, asking for the erasure with a patience of its own so a lock that never frees fails the case instead of hanging it
  async function startErasure(
    seller: Seller
  ): Promise<{ worker: pg.Client; result: Promise<number>; settled: () => boolean }> {
    const worker = await connect(urls.worker)
    await inContext(worker, seller.organizationId)
    await worker.query("SET LOCAL lock_timeout = '20s'")
    let done = false
    const result = worker
      .query<{ n: number }>('SELECT fiscal_erase_seller_after_retention($1, $2) AS n', [
        seller.organizationId,
        seller.hash
      ])
      .then(answer => {
        done = true
        return answer.rows[0]?.n ?? -1
      })
    return { worker, result, settled: () => done }
  }

  const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

  // The backend of the worker is WAITING FOR AN ADVISORY LOCK (not just slow): a pause and an unsettled promise would also pass if the statement had
  // not reached the server yet, or waited for something else
  async function waitsOnAdvisoryLock(worker: pg.Client): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { rows } = await raw.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory') AS waiting`,
        [(worker as unknown as { processID: number }).processID]
      )
      if (rows[0]?.waiting === true) return
      await pause(100)
    }
    throw new Error('the erasure of the worker never waited for an advisory lock')
  }

  // The two sides must name the same lock: the api by lockScope(`<organization>:dsr_seller_request`), the function by the same text. A rename on one
  // side only would leave both tests below green on the copy of the key this file holds, so the source of the api is read here
  it('names the lock the api takes: the scope of lockScope in DsrSellerService is the one of the function', () => {
    const service = readFileSync(
      join(__dirname, '../../apps/api/src/modules/compliance/dsr-seller.service.ts'),
      'utf8'
    )
    expect(service).toContain('lockScope(tx, `${organizationId}:dsr_seller_request`)')
    const migration = readFileSync(
      join(
        __dirname,
        '../../libs/core/database/prisma/migrations/20270328160000_seller_erase_waits_for_request/migration.sql'
      ),
      'utf8'
    )
    expect(migration).toContain(
      "pg_catalog.hashtextextended(p_organization_id || ':dsr_seller_request', 0)"
    )
  })

  it('erases a seller that is due when nobody is opening a request (the control: the purchase is due)', async () => {
    const seller = await dueSeller()
    const { worker, result } = await startErasure(seller)
    expect(await result).toBe(1)
    await worker.query('COMMIT')
    expect(await erased(seller.purchaseId)).toBe(true)
  })

  it('waits while the api holds the lock of the request, and erases nothing once the request is committed', async () => {
    const seller = await dueSeller()
    const { api, found } = await apiHoldsTheLock(seller)
    expect(found).toEqual([seller.purchaseId])

    const { worker, result, settled } = await startErasure(seller)
    await waitsOnAdvisoryLock(worker)
    await pause(WAIT_MS)
    // Still waiting: the erasure did not slip between the read of the api and the insert of its request
    expect(settled()).toBe(false)

    await openTheRequest(api, seller, found)
    await api.query('COMMIT')

    expect(await result).toBe(0)
    await worker.query('COMMIT')
    expect(await erased(seller.purchaseId)).toBe(false)
  })

  // THE ORDER: the lock is taken BEFORE the rows. While the erasure waits for the lock the worker must hold no row of the purchases, or whoever holds
  // the lock and needs those rows (a document made for the purchase takes a share of its row through a foreign key) would wait for the worker while the
  // worker waits for it. The probe is a third connection of the owner (the application role has no UPDATE on the purchases, so it cannot ask for the row
  // lock itself): with the lock taken after the rows, its NOWAIT fails with 55P03 (lock_not_available).
  it('holds no row of the purchases while it waits for the lock: another session takes them without waiting', async () => {
    const seller = await dueSeller()
    const { api } = await apiHoldsTheLock(seller)
    const { worker, result, settled } = await startErasure(seller)
    await waitsOnAdvisoryLock(worker)

    const probe = await connect(urls.owner)
    await probe.query('BEGIN')
    try {
      const rows = await probe.query<{ id: string }>(
        'SELECT id FROM excluded_subject_purchases WHERE organization_id = $1 AND seller_document_hash = $2 FOR UPDATE NOWAIT',
        [seller.organizationId, seller.hash]
      )
      expect(rows.rows.map(row => row.id)).toEqual([seller.purchaseId])
    } finally {
      await probe.query('ROLLBACK')
    }
    expect(settled()).toBe(false)

    await api.query('ROLLBACK')
    expect(await result).toBe(1)
    await worker.query('COMMIT')
  })

  it('goes on and erases when the api gives the lock up without opening a request', async () => {
    const seller = await dueSeller()
    const { api } = await apiHoldsTheLock(seller)

    const { worker, result, settled } = await startErasure(seller)
    await waitsOnAdvisoryLock(worker)
    await pause(WAIT_MS)
    expect(settled()).toBe(false)

    await api.query('ROLLBACK')

    expect(await result).toBe(1)
    await worker.query('COMMIT')
    expect(await erased(seller.purchaseId)).toBe(true)
  })

  it('does not wait for the lock of another organization', async () => {
    const seller = await dueSeller()
    const other = await dueSeller()
    const { api } = await apiHoldsTheLock(other)

    const { worker, result } = await startErasure(seller)
    expect(await result).toBe(1)
    await worker.query('COMMIT')
    await api.query('ROLLBACK')
    expect(await erased(seller.purchaseId)).toBe(true)
    expect(await erased(other.purchaseId)).toBe(false)
  })
})

// The rollback of 20270328160000 puts the body of 20270326100000 back (no lock), refuses when the body is neither of the two it knows, and is safe to
// run twice. Everything runs in a transaction that is thrown away, so the function of the shared database never changes.
describe('the rollback and the migration of the lock of the erasure', () => {
  const root = join(__dirname, '../../libs/core/database')
  const script = (path: string): string =>
    readFileSync(join(root, path), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')
  const rollback = script('rollbacks/20270328160000_seller_erase_waits_for_request.rollback.sql')
  const migration = script(
    'prisma/migrations/20270328160000_seller_erase_waits_for_request/migration.sql'
  )
  const raw = new pg.Client({ connectionString: urls.owner })

  beforeAll(async () => {
    await raw.connect()
  })
  afterAll(async () => {
    await raw.end().catch(() => undefined)
  })

  const body = async (): Promise<string> =>
    (
      await raw.query<{ src: string }>(
        "SELECT prosrc AS src FROM pg_proc WHERE proname = 'fiscal_erase_seller_after_retention'"
      )
    ).rows[0]?.src ?? ''
  const acl = async (): Promise<string> =>
    (
      await raw.query<{ acl: string }>(
        `SELECT coalesce(array_to_string(proacl, ','), '') || '|' || proowner::regrole::text || '|' || prosecdef::text || '|' || array_to_string(proconfig, ',') AS acl
           FROM pg_proc WHERE proname = 'fiscal_erase_seller_after_retention'`
      )
    ).rows[0]?.acl ?? ''
  const inTransaction = async (work: () => Promise<void>): Promise<void> => {
    await raw.query('BEGIN')
    try {
      await work()
    } finally {
      await raw.query('ROLLBACK')
    }
  }

  it('takes the lock now, loses it on rollback (twice without harm) and takes it again; owner, ACL, definer and search_path never change', async () => {
    await inTransaction(async () => {
      const before = await acl()
      expect(await body()).toContain('dsr_seller_request')
      await raw.query(rollback)
      await raw.query(rollback)
      expect(await body()).not.toContain('dsr_seller_request')
      expect(await acl()).toBe(before)
      await raw.query(migration)
      await raw.query(migration)
      expect(await body()).toContain('dsr_seller_request')
      expect(await acl()).toBe(before)
    })
  })

  it('refuses to roll back when the function was changed after the migration, naming the md5, and changes nothing', async () => {
    await inTransaction(async () => {
      await raw.query(
        `CREATE OR REPLACE FUNCTION fiscal_erase_seller_after_retention(p_organization_id text, p_hash text) RETURNS integer
           LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
           AS $$ BEGIN RETURN 0; END $$`
      )
      await raw.query('SAVEPOINT refusal')
      await expect(raw.query(rollback)).rejects.toThrow(
        /fiscal_erase_seller_after_retention was changed after 20270328160000 \(md5 of its body: [0-9a-f]{32}\)/
      )
      await raw.query('ROLLBACK TO SAVEPOINT refusal')
      expect(await body()).toContain('RETURN 0')
    })
  })

  it('restores nothing when the function is already gone (the rollback of 20270326100000 ran first)', async () => {
    await inTransaction(async () => {
      await raw.query('DROP FUNCTION public.fiscal_erase_seller_after_retention(text, text)')
      await raw.query(rollback)
      const { rows } = await raw.query<{ found: string | null }>(
        "SELECT to_regprocedure('public.fiscal_erase_seller_after_retention(text, text)')::text AS found"
      )
      expect(rows[0]?.found).toBeNull()
    })
  })
})
