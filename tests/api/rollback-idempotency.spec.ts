import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import { connectionUrls } from '@platform/core/database-testing'

const ROLLBACKS = join(__dirname, '../../libs/core/database/rollbacks')

// The rollbacks that promise to be safe to run twice (TDD_03 §5.4: a rollback that failed half way, or one repeated by
// hand, must not fail on what the first run already did). Each is run twice, in a transaction that is never committed,
// so nothing of the shared test database changes (the statements do take their locks until the end of each case, so
// the suites of this folder run one at a time, `--runInBand`, as the migration specs rely on). Add a rollback here when it is made idempotent.
// With the columns each one removes, to check that the first run did its work and the second found it done
const IDEMPOTENT = [
  ['20261028120000_plugin_installations.rollback.sql', 'channel_connections', 'installation_id'],
  ['20261215120000_plugin_webhooks.rollback.sql', 'plugin_installations', 'webhook_secret'],
  ['20261215120000_plugin_webhooks.rollback.sql', 'webhook_deliveries', 'plugin_installation_id'],
  ['20261217100000_finance_receipts.rollback.sql', 'finance_transactions', 'document_media_id'],
  ['20261217100000_finance_receipts.rollback.sql', 'media', 'finance_transaction_id'],
  ['20270208100000_fiscal_delivery_by_hand.rollback.sql', 'fiscal_deliveries', 'hand_means'],
  ['20270208100000_fiscal_delivery_by_hand.rollback.sql', 'fiscal_deliveries', 'handed_over_by'],
  ['20270208100000_fiscal_delivery_by_hand.rollback.sql', 'fiscal_deliveries', 'handed_over_at'],
  [
    '20270211100000_purchase_document_issued_on.rollback.sql',
    'purchase_receipt_documents',
    'issued_on'
  ],
  ['20270213100000_fiscal_void_event.rollback.sql', 'fiscal_documents', 'void_event_encrypted'],
  ['20270214100000_fiscal_contingency_batch.rollback.sql', 'fiscal_documents', 'batch_id'],
  ['20270221100000_orders_exchange_credit_mode.rollback.sql', 'orders', 'exchange_credit_mode'],
  [
    '20270222100000_fiscal_batch_abandon.rollback.sql',
    'fiscal_contingency_batches',
    'abandoned_at'
  ],
  [
    '20270222100000_fiscal_batch_abandon.rollback.sql',
    'fiscal_contingency_batches',
    'abandon_reason'
  ],
  ['20270223100000_fiscal_purchase_document.rollback.sql', 'fiscal_documents', 'purchase_id'],
  ['20270316100000_finance_sweep_refund_writeoff.rollback.sql', 'order_returns', 'refunded_at'],
  ['20270316100000_finance_sweep_refund_writeoff.rollback.sql', 'shipments', 'written_off_at'],
  ['20270317100000_orders_paid_at.rollback.sql', 'orders', 'paid_at'],
  ['20270324100000_exports_format_version.rollback.sql', 'exports', 'format_version']
] as const

// The script has its own BEGIN and COMMIT: the case wraps it in the transaction it throws away
function body(file: string): string {
  return readFileSync(join(ROLLBACKS, file), 'utf8')
    .split('\n')
    .filter(line => !/^\s*(BEGIN|COMMIT);\s*$/i.test(line))
    .join('\n')
}

describe('Rollbacks that are safe to run twice', () => {
  let client: pg.Client

  beforeAll(async () => {
    client = new pg.Client({ connectionString: connectionUrls().owner })
    await client.connect()
  })
  afterAll(async () => {
    await client.end()
  })

  const hasColumn = async (table: string, column: string): Promise<boolean> =>
    (
      await client.query(
        `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2 AND NOT attisdropped`,
        [table, column]
      )
    ).rowCount === 1

  // A rollback that would lose evidence refuses with the count; the refusal is inside a savepoint so the case goes on, and it changes nothing
  const refuses = async (sql: string, message: RegExp): Promise<void> => {
    await client.query('SAVEPOINT refusal')
    await expect(client.query(sql)).rejects.toThrow(message)
    await client.query('ROLLBACK TO SAVEPOINT refusal')
  }

  it.each(IDEMPOTENT)('%s runs a second time without failing', async (file, table, column) => {
    const sql = body(file)
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT)\b\s*;/i)
    await client.query('BEGIN')
    try {
      expect(await hasColumn(table, column)).toBe(true)
      await client.query(sql)
      // The first run did its work: the column the migration added is gone
      expect(await hasColumn(table, column)).toBe(false)
      // The second run finds the first one's work done
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the roles of returns and VAT deletes only the accounts and mappings its migration wrote, and only those with no entries
  // (the cases with rows are in `finance-returns-vat-roles-migration.spec.ts`): run twice on the database as it is, it must not fail and must
  // not take a row of any other account
  it('20270217100000_finance_returns_vat_roles.rollback.sql runs twice and touches only the rows its migration wrote', async () => {
    const sql = body('20270217100000_finance_returns_vat_roles.rollback.sql')
    const others = `SELECT count(*)::int AS n FROM ledger_accounts WHERE NOT (code IN ('1402','1405','1406','2103','6113') AND id = md5(organization_id || ':finance_returns_vat:' || code)::uuid::text)`
    await client.query('BEGIN')
    try {
      const before = (await client.query<{ n: number }>(others)).rows[0]
      await client.query(sql)
      await client.query(sql)
      expect((await client.query<{ n: number }>(others)).rows[0]).toEqual(before)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the single opening balance drops the trigger and its function and touches no row of the journal (entries written with
  // it stay), and the second run finds the first one's work done
  it('20270311100000_single_opening_balance.rollback.sql drops the trigger and the function, twice, and keeps the journal', async () => {
    const sql = body('20270311100000_single_opening_balance.rollback.sql')
    const count = async (query: string): Promise<number> =>
      (await client.query<{ n: number }>(query)).rows[0]?.n ?? -1
    const triggers = `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_journal_entries_single_opening' AND NOT tgisinternal`
    const functions = `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'check_single_opening_balance' AND pronamespace = 'public'::regnamespace`
    const entries = `SELECT count(*)::int AS n FROM journal_entries`
    await client.query('BEGIN')
    try {
      expect(await count(triggers)).toBe(1)
      expect(await count(functions)).toBe(1)
      const before = await count(entries)
      await client.query(sql)
      expect(await count(triggers)).toBe(0)
      expect(await count(functions)).toBe(0)
      await client.query(sql)
      expect(await count(entries)).toBe(before)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // 20270210100000: the code of an invalidation event is fixed at its first attempt; sending again would make another one, so the rollback refuses
  // while a document holds one, with the count
  it('20270210100000_fiscal_void_event_code.rollback.sql refuses while a document holds an event code, and runs twice when none does', async () => {
    const sql = body('20270210100000_fiscal_void_event_code.rollback.sql')
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, sequence_number, document_type, status, provider_id, environment,
           issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, void_reason, voided_by, voided_at, void_event_code, void_event_at, updated_at)
         VALUES ('rb-vc', 'o', 's', 'od', 987654330, 'pending', 'accepted', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, NULL, NULL, NULL, 'RB-EVENT-CODE', now(), now())`
      )
      await refuses(sql, /invalidation event code of 1 fiscal document\(s\) exists/u)
      expect(await hasColumn('fiscal_documents', 'void_event_code')).toBe(true)
      expect(
        (await client.query(`SELECT void_event_code FROM fiscal_documents WHERE id = 'rb-vc'`)).rows
      ).toEqual([{ void_event_code: 'RB-EVENT-CODE' }])
      // The check of the table ties the code to its moment (both set or both null), so the code alone is what the guard reads
      await client.query('SAVEPOINT tie')
      await expect(
        client.query(`UPDATE fiscal_documents SET void_event_at = NULL WHERE id = ANY($1)`, [
          ['rb-vc']
        ])
      ).rejects.toThrow(/fiscal_documents_void_event_chk/u)
      await client.query('ROLLBACK TO SAVEPOINT tie')
      await expect(
        client.query(`UPDATE fiscal_documents SET void_event_code = NULL WHERE id = ANY($1)`, [
          ['rb-vc']
        ])
      ).rejects.toThrow(/fiscal_documents_void_event_chk/u)
      await client.query('ROLLBACK TO SAVEPOINT tie')
      await client.query(
        `UPDATE fiscal_documents SET void_event_code = NULL, void_event_at = NULL WHERE id = 'rb-vc'`
      )
      await client.query(sql)
      expect(await hasColumn('fiscal_documents', 'void_event_code')).toBe(false)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // 20270221100000 compares what was posted, it does not only count: a 'gross' replacement that has a sale entry (or a fiscal document) would be
  // read 'net' by the books after the rollback, so it refuses; a 'net' one with an entry, and a 'gross' one with nothing posted, do not stop it
  it('20270221100000_orders_exchange_credit_mode.rollback.sql refuses for a gross replacement that is posted, not for a net one or an unposted gross one', async () => {
    const sql = body('20270221100000_orders_exchange_credit_mode.rollback.sql')
    const seed = async (
      id: string,
      mode: string,
      posted: false | 'entry' | 'document'
    ): Promise<void> => {
      await client.query(
        `INSERT INTO orders (id, store_id, customer_id, order_number, subtotal_cents, total_cents, payment_method, created_by, updated_at)
         VALUES ($1, 's', 'c', $1, 1000, 500, 'cash', 'u', now()), ($1 || '-orig', 's', 'c', $1 || '-orig', 1000, 1000, 'cash', 'u', now())`,
        [id]
      )
      await client.query(
        `UPDATE orders SET exchange_of_order_id = $1 || '-orig', exchange_credit_mode = $2 WHERE id = $1`,
        [id, mode]
      )
      if (posted === 'document') {
        await client.query(
          `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, sequence_number, document_type, status, provider_id, environment,
             issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, updated_at)
           VALUES ('rb-fd-' || $1, 'o', 's', $1, 987654400 + length($1), 'pending', 'queued', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, now())`,
          [id]
        )
      }
      if (posted === 'entry') {
        await client.query(
          `INSERT INTO journal_entries (id, organization_id, number, entry_date, period_id, type, idempotency_key, total_cents, origin, hash, source_type, source_id)
           VALUES ('rb-je-' || $1, 'rb-org-' || $1, 1, '2026-11-10', 'rb-p', 'sale', 'order:' || $1 || ':sale', 1, 'system', $2, 'order', $1)`,
          [id, 'a'.repeat(64)]
        )
      }
    }
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await seed('rb-net', 'net', 'entry')
      await seed('rb-gross-idle', 'gross', false)
      await client.query('SAVEPOINT clean')
      await client.query(sql)
      expect(await hasColumn('orders', 'exchange_credit_mode')).toBe(false)
      await client.query('ROLLBACK TO SAVEPOINT clean')
      // Each place a posting lives is a leg of the guard, and each leg refuses on its own (a mutant removes one leg at a time)
      await client.query('SAVEPOINT legs')
      await seed('rb-gross', 'gross', 'entry')
      await refuses(
        sql,
        /1 replacement order\(s\) booked gross have a posted sale entry or fiscal document \(2 gross in all\)/u
      )
      await client.query('ROLLBACK TO SAVEPOINT legs')
      await seed('rb-gross-fd', 'gross', 'document')
      await refuses(
        sql,
        /1 replacement order\(s\) booked gross have a posted sale entry or fiscal document \(2 gross in all\)/u
      )
      await client.query('ROLLBACK TO SAVEPOINT legs')
      // A place that is no longer there is not read (a run after it went must not fail): with the two renamed away, the guard has no leg
      await client.query('ALTER TABLE journal_entries RENAME TO rb_journal_entries_away')
      await client.query('ALTER TABLE fiscal_documents RENAME TO rb_fiscal_documents_away')
      await client.query('SAVEPOINT away')
      await client.query(sql)
      expect(await hasColumn('orders', 'exchange_credit_mode')).toBe(false)
      await client.query('ROLLBACK TO SAVEPOINT away')
      await client.query('ALTER TABLE rb_journal_entries_away RENAME TO journal_entries')
      await client.query('ALTER TABLE rb_fiscal_documents_away RENAME TO fiscal_documents')
      await seed('rb-gross', 'gross', 'entry')
      await refuses(
        sql,
        /1 replacement order\(s\) booked gross have a posted sale entry or fiscal document \(2 gross in all\)/u
      )
      expect(await hasColumn('orders', 'exchange_credit_mode')).toBe(true)
      expect(
        (await client.query(`SELECT 1 FROM orders WHERE exchange_credit_mode = 'gross'`)).rowCount
      ).toBe(2)
      // Reversed by hand (the entry removed), it runs
      await client.query('DELETE FROM journal_entries WHERE id = ANY($1)', [['rb-je-rb-gross']])
      await client.query(sql)
      expect(await hasColumn('orders', 'exchange_credit_mode')).toBe(false)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the mode of the credit of a replacement drops the column and its check and keeps every order: a replacement keeps its
  // link to the order it replaces, a plain order is untouched, and the second run finds nothing to do. Rows are written with the foreign
  // keys off for the transaction, never committed.
  it('20270221100000_orders_exchange_credit_mode.rollback.sql keeps the orders, with rows holding a mode, and runs a second time on the result', async () => {
    const sql = body('20270221100000_orders_exchange_credit_mode.rollback.sql')
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO orders (id, store_id, customer_id, order_number, subtotal_cents, total_cents, payment_method, created_by, updated_at)
         VALUES ('rb-o1', 's', 'c', 'RB-1', 1000, 1000, 'cash', 'u', now()),
                ('rb-o2', 's', 'c', 'RB-2', 1000, 500, 'cash', 'u', now())`
      )
      await client.query(
        `UPDATE orders SET exchange_of_order_id = 'rb-o1', exchange_credit_mode = 'gross' WHERE id = 'rb-o2'`
      )
      // The check keeps a mode out of a plain order
      await expect(
        client.query(`UPDATE orders SET exchange_credit_mode = 'net' WHERE id = 'rb-o1'`)
      ).rejects.toThrow(/orders_exchange_credit_mode_check/)
    } finally {
      await client.query('ROLLBACK')
    }
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO orders (id, store_id, customer_id, order_number, subtotal_cents, total_cents, payment_method, created_by, updated_at)
         VALUES ('rb-o1', 's', 'c', 'RB-1', 1000, 1000, 'cash', 'u', now()),
                ('rb-o2', 's', 'c', 'RB-2', 1000, 500, 'cash', 'u', now())`
      )
      await client.query(
        `UPDATE orders SET exchange_of_order_id = 'rb-o1', exchange_credit_mode = 'gross' WHERE id = 'rb-o2'`
      )
      await client.query(sql)
      expect(await hasColumn('orders', 'exchange_credit_mode')).toBe(false)
      const rows = await client.query(
        `SELECT id, exchange_of_order_id, total_cents FROM orders WHERE id LIKE 'rb-o%' ORDER BY id`
      )
      expect(rows.rows).toEqual([
        { id: 'rb-o1', exchange_of_order_id: null, total_cents: 1000 },
        { id: 'rb-o2', exchange_of_order_id: 'rb-o1', total_cents: 500 }
      ])
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the day of issue drops the column and the index of the month and keeps every row: a document keeps its codes, a mark keeps
  // its reason, and the second run finds nothing to do. Rows are written with the foreign keys off for the transaction, never committed.
  it('20270211100000_purchase_document_issued_on.rollback.sql keeps the documents and the marks, and runs a second time on the result', async () => {
    const sql = body('20270211100000_purchase_document_issued_on.rollback.sql')
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO purchase_receipt_documents (id, organization_id, receipt_id, issued_on, document_class, document_type, generation_code, purchase_origin, expense_class, sector, cost_type, annex_exclusion, created_by)
         VALUES ('rb-d1', 'o', 'r1', '2026-02-05', '4', '03', 'RB-CODE-1', 'internal', '1', '2', '5', NULL, 'u'),
                ('rb-d2', 'o', 'r2', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'not_deductible', 'u')`
      )
      expect(
        (
          await client.query(
            `SELECT to_regclass('purchase_receipts_organization_id_received_on_idx') AS found`
          )
        ).rows[0]
      ).toEqual({ found: 'purchase_receipts_organization_id_received_on_idx' })
      await client.query(sql)
      expect(await hasColumn('purchase_receipt_documents', 'issued_on')).toBe(false)
      expect(
        (
          await client.query(
            `SELECT to_regclass('purchase_receipts_organization_id_received_on_idx') AS found`
          )
        ).rows[0]
      ).toEqual({ found: null })
      const rows = await client.query(
        `SELECT id, document_type, generation_code, annex_exclusion FROM purchase_receipt_documents WHERE id LIKE 'rb-d%' ORDER BY id`
      )
      expect(rows.rows).toEqual([
        { id: 'rb-d1', document_type: '03', generation_code: 'RB-CODE-1', annex_exclusion: null },
        {
          id: 'rb-d2',
          document_type: null,
          generation_code: null,
          annex_exclusion: 'not_deductible'
        }
      ])
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the constancia of the exported annexes drops its two append-only tables with rows in them (the triggers refuse a DELETE, never
  // a DROP) and its function; the second run finds nothing. Rows are written with the foreign keys off for the transaction, never committed.
  it('20270218100000_fiscal_annex_export_constancy.rollback.sql refuses with a constancia, and drops the tables once it is moved out, and runs a second time on the result', async () => {
    const sql = body('20270218100000_fiscal_annex_export_constancy.rollback.sql')
    const present = async (name: string): Promise<boolean> =>
      (await client.query<{ found: string | null }>(`SELECT to_regclass($1) AS found`, [name]))
        .rows[0]?.found != null
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_annex_exports (id, organization_id, annex_id, year, month, row_count, content_sha256, sources_sha256, exported_by)
         VALUES ('rb-x1', 'o', 'purchases', 2026, 10, 1, '${'a'.repeat(64)}', '${'b'.repeat(64)}', 'u')`
      )
      await client.query(
        `INSERT INTO fiscal_annex_export_items (id, organization_id, export_id, receipt_id, source_sha256, included)
         VALUES ('rb-i1', 'o', 'rb-x1', 'r1', '${'c'.repeat(64)}', true)`
      )
      expect(await present('fiscal_annex_exports')).toBe(true)
      // With a constancia it REFUSES, with the count, and drops nothing
      await refuses(sql, /constancia of exported annexes exists \(1 export\(s\), 1 item\(s\)\)/u)
      // Each table is a leg of the guard and refuses on its own
      await client.query('SAVEPOINT legs')
      await client.query('DELETE FROM fiscal_annex_export_items WHERE id = ANY($1)', [['rb-i1']])
      await refuses(sql, /\(1 export\(s\), 0 item\(s\)\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      await client.query('DELETE FROM fiscal_annex_exports WHERE id = ANY($1)', [['rb-x1']])
      await refuses(sql, /\(0 export\(s\), 1 item\(s\)\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      expect(await present('fiscal_annex_exports')).toBe(true)
      expect(await present('fiscal_annex_export_items')).toBe(true)
      // The person who moved the evidence out removes it on purpose (the triggers are off in this transaction)
      await client.query('DELETE FROM fiscal_annex_export_items WHERE id = ANY($1)', [['rb-i1']])
      await client.query('DELETE FROM fiscal_annex_exports WHERE id = ANY($1)', [['rb-x1']])
      // The items of the annex 5 (20270226100000) point at the header: its own rollback goes first in a real rollback (it refuses while a constancia
      // exists, so there the evidence is removed on purpose first); this setup holds none
      await client.query('DROP TABLE IF EXISTS fiscal_annex_export_purchase_items')
      await client.query(sql)
      expect(await present('fiscal_annex_exports')).toBe(false)
      expect(await present('fiscal_annex_export_items')).toBe(false)
      expect(
        (
          await client.query(
            `SELECT 1 FROM pg_proc WHERE proname = 'forbid_fiscal_annex_export_change'`
          )
        ).rowCount
      ).toBe(0)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the constancia of the annex 5 REFUSES to run while an item exists (it is the evidence of what a filed month held); with none it drops
  // the append-only table and its own function (the header and its function stay: they are the ones of the annex of purchases) and runs a second
  // time on the result. Rows are written with the foreign keys off for the transaction, never committed.
  describe('20270226100000_fiscal_annex_export_purchase_items.rollback.sql', () => {
    const sql = body('20270226100000_fiscal_annex_export_purchase_items.rollback.sql')
    // The suite never touches the shared table (other suites write their constancias in it): a TEMPORARY table of the same name and shape covers it
    // for the transaction (the script names the table without a schema, so it finds the temporary one first), and the transaction is rolled back
    const cover = async (): Promise<void> => {
      await client.query('SET LOCAL search_path = pg_temp, public')
      await client.query(
        'CREATE TEMP TABLE fiscal_annex_export_purchase_items (LIKE public.fiscal_annex_export_purchase_items INCLUDING ALL)'
      )
    }
    const covered = async (): Promise<boolean> =>
      (
        await client.query<{ found: string | null }>(
          `SELECT to_regclass('pg_temp.fiscal_annex_export_purchase_items') AS found`
        )
      ).rows[0]?.found != null
    const functions = async (name: string): Promise<number> =>
      (await client.query(`SELECT 1 FROM pg_proc WHERE proname = $1`, [name])).rowCount ?? -1

    it('refuses while an item exists and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query(
          `INSERT INTO fiscal_annex_export_purchase_items (id, organization_id, export_id, purchase_id, source_sha256, invoice_state, invoice_document_id, included)
           VALUES ('rb-pi1', 'o', 'rb-x5', 'p1', '${'c'.repeat(64)}', 'accepted', 'd1', true)`
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/constancia of an exported annex 5 exists/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(await covered()).toBe(true)
        expect(await functions('forbid_fiscal_annex_export_purchase_item_change')).toBe(1)
        expect(
          (
            await client.query(
              `SELECT 1 FROM fiscal_annex_export_purchase_items WHERE id = 'rb-pi1'`
            )
          ).rowCount
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the table and its function when no item exists, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        // The shared table's own triggers hold its function: as in a real rollback the table is gone when the function is dropped. It goes inside this
        // transaction only (its rows are never read here: the script sees the temporary table) and comes back with the ROLLBACK
        await client.query('DROP TABLE public.fiscal_annex_export_purchase_items')
        await client.query(sql)
        expect(await covered()).toBe(false)
        expect(await functions('forbid_fiscal_annex_export_purchase_item_change')).toBe(0)
        // the header and its function stay: they are the ones of the annex of purchases
        expect(await functions('forbid_fiscal_annex_export_change')).toBe(1)
        // The second run finds neither the table nor the function: with the schema of the table out of reach it must be a no-op
        await client.query('SET LOCAL search_path = pg_temp')
        await client.query(sql)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the settlements of the lines of the remittances REFUSES to run while a row exists (the entries that later remittances and write-offs posted
  // depend on it); with none it drops the append-only table and its functions, and runs a second time on the result. A temporary table of the same name covers
  // the shared one for the transaction, which is rolled back.
  describe('20270306100000_cod_remittance_line_settlements.rollback.sql', () => {
    const sql = body('20270306100000_cod_remittance_line_settlements.rollback.sql')
    const cover = async (): Promise<void> => {
      await client.query('SET LOCAL search_path = pg_temp, public')
      await client.query(
        'CREATE TEMP TABLE cod_remittance_line_settlements (LIKE public.cod_remittance_line_settlements INCLUDING ALL)'
      )
    }
    const covered = async (): Promise<boolean> =>
      (
        await client.query<{ found: string | null }>(
          `SELECT to_regclass('pg_temp.cod_remittance_line_settlements') AS found`
        )
      ).rows[0]?.found != null
    const functions = async (): Promise<number> =>
      (
        await client.query(
          `SELECT 1 FROM pg_proc WHERE proname IN ('forbid_cod_remittance_line_settlement_change', 'check_cod_remittance_line_settlement')`
        )
      ).rowCount ?? -1

    it('refuses while a settlement exists and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query(
          `INSERT INTO cod_remittance_line_settlements (id, organization_id, store_id, remittance_id, line_id, shipment_id, entry_id, reported_cents, deducted_cents, cleared_cents, kept_fee)
           VALUES ('rb-s1', 'o', 's', 'r', 'l', 'sh', 'e', 100, 10, 110, true)`
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/a settlement of a line .* exists/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(await covered()).toBe(true)
        expect(await functions()).toBe(2)
        expect(
          (await client.query(`SELECT 1 FROM cod_remittance_line_settlements WHERE id = 'rb-s1'`))
            .rowCount
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the table and its functions when no settlement exists, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query('DROP TABLE public.cod_remittance_line_settlements')
        await client.query(sql)
        expect(await covered()).toBe(false)
        expect(await functions()).toBe(0)
        await client.query('SET LOCAL search_path = pg_temp')
        await client.query(sql)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the surplus holds REFUSES to run while a hold exists, of any status (a pending one is a surplus nobody decided, a decided one is the
  // evidence of its entry); with none it drops the append-only table, its functions and the cap of the connection, and runs a second time on the result.
  // A temporary table of the same name covers the shared one for the transaction, which is rolled back.
  describe('20270325100000_cod_surplus_holds.rollback.sql', () => {
    const sql = body('20270325100000_cod_surplus_holds.rollback.sql')
    const cover = async (): Promise<void> => {
      await client.query('SET LOCAL search_path = pg_temp, public')
      await client.query(
        'CREATE TEMP TABLE cod_surplus_holds (LIKE public.cod_surplus_holds INCLUDING ALL)'
      )
    }
    const covered = async (): Promise<boolean> =>
      (
        await client.query<{ found: string | null }>(
          `SELECT to_regclass('pg_temp.cod_surplus_holds') AS found`
        )
      ).rows[0]?.found != null
    const functions = async (): Promise<number> =>
      (
        await client.query(
          `SELECT 1 FROM pg_proc WHERE proname IN ('decide_cod_surplus_hold', 'check_cod_surplus_hold_bound', 'check_cod_surplus_hold_decision', 'forbid_cod_surplus_hold_change')`
        )
      ).rowCount ?? -1

    it('refuses while a hold exists and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query(
          `INSERT INTO cod_surplus_holds (id, organization_id, store_id, remittance_id, line_id, shipment_id, surplus_cents, cap_cents)
           VALUES ('rb-h1', 'o', 's', 'r', 'l', 'sh', 500, 0)`
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/a surplus hold exists/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(await covered()).toBe(true)
        expect(await functions()).toBe(4)
        expect(
          (await client.query(`SELECT 1 FROM cod_surplus_holds WHERE id = 'rb-h1'`)).rowCount
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    // The journal is never rewritten: an entry whose source is a hold stops the rollback, which then changes nothing (the lists of sources keep the value). Rows
    // are written with the foreign keys and triggers off for the transaction, never committed.
    it('refuses while an entry of a surplus decision exists, and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO journal_entries (id, organization_id, number, entry_date, period_id, type, idempotency_key, total_cents, origin, hash, source_type, source_id)
           VALUES ('rb-je1', 'rb-o', 1, '2026-11-10', 'rb-p', 'cod_remittance', 'line:rb-l:surplus', 1, 'system', $1, 'cod_surplus_hold', 'rb-l')`,
          ['a'.repeat(64)]
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/an entry of a surplus decision exists/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(
          (await client.query(`SELECT 1 FROM journal_entries WHERE id = 'rb-je1'`)).rowCount
        ).toBe(1)
        expect(
          (
            await client.query<{ def: string }>(
              `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_journal_entries_source_type'`
            )
          ).rows[0]?.def
        ).toContain('cod_surplus_hold')
      } finally {
        await client.query('ROLLBACK')
      }
    })

    // A failure of the posting of a surplus is an alarm, not books: the rollback takes it away BEFORE it puts back the list of sources that would refuse it
    it('removes the open failures of a surplus before it puts the old list of sources back', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query('SET LOCAL search_path = pg_temp, public')
        await client.query(
          'CREATE TEMP TABLE cod_surplus_holds (LIKE public.cod_surplus_holds INCLUDING ALL)'
        )
        await client.query('DROP TABLE public.cod_surplus_holds')
        await client.query(
          `INSERT INTO public.finance_posting_failures (id, organization_id, source_type, source_id, event_kind, reason, updated_at)
           VALUES ('rb-f1', 'rb-o', 'cod_surplus_hold', 'rb-l', 'surplus_decision', 'role_not_mapped', now())`
        )
        await client.query(sql)
        expect(
          (await client.query(`SELECT 1 FROM public.finance_posting_failures WHERE id = 'rb-f1'`))
            .rowCount
        ).toBe(0)
        expect(
          (
            await client.query<{ def: string }>(
              `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_finance_posting_failures_source_type'`
            )
          ).rows[0]?.def
        ).not.toContain('cod_surplus_hold')
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the table, its functions and the cap when no hold exists, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query('DROP TABLE public.cod_surplus_holds')
        await client.query(sql)
        expect(await covered()).toBe(false)
        expect(await functions()).toBe(0)
        await client.query('SET LOCAL search_path = pg_temp')
        await client.query(sql)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the voids of the records REFUSES to run while a void exists (it is the evidence that a record that may have been declared no longer
  // stands); with none it drops the append-only table and its function, and runs a second time on the result. A temporary table of the same name covers
  // the shared one for the transaction, which is rolled back.
  describe('20270227100000_excluded_subject_purchase_voids.rollback.sql', () => {
    const sql = body('20270227100000_excluded_subject_purchase_voids.rollback.sql')
    const cover = async (): Promise<void> => {
      await client.query('SET LOCAL search_path = pg_temp, public')
      await client.query(
        'CREATE TEMP TABLE excluded_subject_purchase_voids (LIKE public.excluded_subject_purchase_voids INCLUDING ALL)'
      )
    }
    const covered = async (): Promise<boolean> =>
      (
        await client.query<{ found: string | null }>(
          `SELECT to_regclass('pg_temp.excluded_subject_purchase_voids') AS found`
        )
      ).rows[0]?.found != null
    const found = async (name: string): Promise<boolean> =>
      (await client.query<{ found: string | null }>(`SELECT to_regclass($1) AS found`, [name]))
        .rows[0]?.found != null
    const functions = async (): Promise<number> =>
      (
        await client.query(
          `SELECT 1 FROM pg_proc WHERE proname = 'forbid_excluded_subject_purchase_void_change'`
        )
      ).rowCount ?? -1

    it('refuses while a void exists and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query(
          `INSERT INTO excluded_subject_purchase_voids (id, organization_id, purchase_id, reason, voided_by)
           VALUES ('rb-v1', 'o', 'p1', 'correction', 'u')`
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/a void of a record .* exists/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(await covered()).toBe(true)
        expect(await functions()).toBe(1)
        expect(
          (await client.query(`SELECT 1 FROM excluded_subject_purchase_voids WHERE id = 'rb-v1'`))
            .rowCount
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the table and its function when no void exists, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        await client.query('DROP TABLE public.excluded_subject_purchase_voids')
        await client.query(sql)
        expect(await covered()).toBe(false)
        expect(await functions()).toBe(0)
        expect(
          (
            await client.query(
              `SELECT 1 FROM pg_proc WHERE proname IN ('hold_excluded_subject_document_code', 'release_excluded_subject_document_code')`
            )
          ).rowCount
        ).toBe(0)
        // The branch that gives the partial unique index of the code back (no code repeats here), and the table of the codes goes
        expect(
          (
            await client.query(
              `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'excluded_subject_purchases'
                 AND indexname = 'excluded_subject_purchases_organization_id_generation_code_key'`
            )
          ).rowCount
        ).toBe(1)
        expect(await found('excluded_subject_document_codes')).toBe(false)
        await client.query('SET LOCAL search_path = pg_temp')
        await client.query(sql)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('refuses to give the unique index back while two records carry the same electronic document, and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await cover()
        // A temporary copy of the table of the records stands for the shared one (the suite never writes into it), with two records of one code
        await client.query(
          'CREATE TEMP TABLE excluded_subject_purchases (LIKE public.excluded_subject_purchases INCLUDING DEFAULTS)'
        )
        await client.query(
          `INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, document_series,
             generation_code, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
           SELECT 'rb-r' || n, 'o', 'rb-k' || n, now(), '2', '\\x00', 'S', 'SAME-CODE', 1, 0, 0, '1', '2', '2', '1', 'u' FROM generate_series(1, 2) AS n`
        )
        await client.query('SAVEPOINT before_rollback')
        await expect(client.query(sql)).rejects.toThrow(/same electronic document/u)
        await client.query('ROLLBACK TO SAVEPOINT before_rollback')
        expect(await covered()).toBe(true)
        expect(await functions()).toBe(1)
        expect(await found('excluded_subject_document_codes')).toBe(true)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the guard of a void against a live invoice (D20b-3) only drops two triggers and their functions: no row is touched. It runs twice,
  // and after the rollback of the tables the triggers are on (their absence is what the second run and the order of the rollbacks rely on).
  describe('20270301100000_excluded_subject_void_live_invoice_guard.rollback.sql', () => {
    const sql = body('20270301100000_excluded_subject_void_live_invoice_guard.rollback.sql')
    const guards = async (): Promise<{ triggers: number; functions: number }> => ({
      triggers:
        (
          await client.query(
            `SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('trg_excluded_subject_purchase_voids_no_live_invoice', 'trg_fiscal_documents_no_invoice_of_voided_record')`
          )
        ).rowCount ?? -1,
      functions:
        (
          await client.query(
            `SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('guard_excluded_subject_void_live_invoice', 'guard_excluded_subject_invoice_of_voided_record')`
          )
        ).rowCount ?? -1
    })

    it('drops the two triggers and the two functions, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        expect(await guards()).toEqual({ triggers: 2, functions: 2 })
        await client.query(sql)
        expect(await guards()).toEqual({ triggers: 0, functions: 0 })
        await client.query(sql)
        expect(await guards()).toEqual({ triggers: 0, functions: 0 })
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('runs when the table of the voids is gone already (the rollback of the tables went first)', async () => {
      await client.query('BEGIN')
      try {
        await client.query('DROP TABLE public.excluded_subject_purchase_voids CASCADE')
        await client.query(sql)
        expect(await guards()).toEqual({ triggers: 0, functions: 0 })
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the hand delivery changes data: the rows recorded by hand go back to not sent, the second run finds none and does not fail
  // on the columns the first one dropped. Rows are written with the foreign keys off for the transaction (the owner), and never committed.
  it('20270208100000_fiscal_delivery_by_hand.rollback.sql refuses while a hand delivery exists, and runs a second time on the result', async () => {
    const sql = body('20270208100000_fiscal_delivery_by_hand.rollback.sql')
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_deliveries (id, organization_id, store_id, document_id, order_id, status, route, reason, hand_means, handed_over_by, handed_over_at)
         VALUES ('rb-1', 'o', 's', 'd1', 'o1', 'sent', 'manual', 'no_channel', 'download', 'u', now()),
                ('rb-2', 'o', 's', 'd2', 'o2', 'sent', 'manual', NULL, 'paper', 'u', now()),
                ('rb-3', 'o', 's', 'd3', 'o3', 'sent', 'email', NULL, NULL, NULL, NULL),
                ('rb-4', 'o', 's', 'd4', 'o4', 'not_sent', 'none', 'too_large', NULL, NULL, NULL)`
      )
      // With deliveries recorded by hand it REFUSES, with the count, and changes nothing
      await refuses(sql, /2 delivery\(ies\) recorded by hand exist/u)
      expect(await hasColumn('fiscal_deliveries', 'hand_means')).toBe(true)
      expect(
        (await client.query(`SELECT 1 FROM fiscal_deliveries WHERE route = 'manual'`)).rowCount
      ).toBe(2)
      await client.query('DELETE FROM fiscal_deliveries WHERE id = ANY($1)', [['rb-1', 'rb-2']])
      await client.query(sql)
      const rows = await client.query(
        `SELECT id, status, route, reason FROM fiscal_deliveries WHERE id LIKE 'rb-%' ORDER BY id`
      )
      expect(rows.rows).toEqual([
        { id: 'rb-3', status: 'sent', route: 'email', reason: null },
        { id: 'rb-4', status: 'not_sent', route: 'none', reason: 'too_large' }
      ])
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the sealed event: with a voided row that holds one, the first run takes the column, the function of the re-seal and the
  // check away and gives the guard the form it had before (it no longer names the column); the second finds it done. Written with the triggers
  // off for the transaction (replica role), never committed.
  it('20270213100000_fiscal_void_event.rollback.sql drops the column, the function and the check, with an event sealed in a row, and runs twice', async () => {
    const sql = body('20270213100000_fiscal_void_event.rollback.sql')
    const hasFunction = async (): Promise<boolean> =>
      (await client.query(`SELECT 1 FROM pg_proc WHERE proname = 'fiscal_reseal_void_event'`))
        .rowCount === 1
    const guardNamesColumn = async (): Promise<boolean> =>
      (
        await client.query<{ named: boolean }>(
          `SELECT prosrc LIKE '%void_event_encrypted%' AS named FROM pg_proc WHERE proname = 'fiscal_document_guard'`
        )
      ).rows[0]?.named === true
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, sequence_number, document_type, status, provider_id, environment,
           issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, void_reason, voided_by, voided_at, void_event_encrypted, updated_at)
         VALUES ('rb-doc', 'o', 's', 'od', 987654321, 'pending', 'voided', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, 'r', 'u', now(), '\\x0102', now())`
      )
      expect(await hasFunction()).toBe(true)
      expect(await guardNamesColumn()).toBe(true)
      // With a sealed event it REFUSES, with the count, and drops nothing
      await refuses(sql, /signed invalidation event of 1 fiscal document\(s\) exists/u)
      expect(await hasColumn('fiscal_documents', 'void_event_encrypted')).toBe(true)
      expect(await hasFunction()).toBe(true)
      // Once the event is moved out (the check allows NULL) the rollback runs
      await client.query(
        `UPDATE fiscal_documents SET void_event_encrypted = NULL WHERE id = 'rb-doc'`
      )
      await client.query(sql)
      expect(await hasColumn('fiscal_documents', 'void_event_encrypted')).toBe(false)
      expect(await hasFunction()).toBe(false)
      expect(await guardNamesColumn()).toBe(false)
      const check = await client.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_documents_void_event_encrypted_chk'`
      )
      expect(check.rowCount).toBe(0)
      // The row stays: only the sealed event goes with the column
      expect(
        (await client.query(`SELECT 1 FROM fiscal_documents WHERE id = 'rb-doc'`)).rowCount
      ).toBe(1)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })
  // The rollback of the lots: with a lot and a document held in it, the first run takes the column, the check, the table and its guard away and
  // gives the guard of the documents the form of 20270213100000 (it no longer names the column); the second finds it done. Written with the
  // triggers off for the transaction (replica role), never committed.
  it('20270214100000_fiscal_contingency_batch.rollback.sql drops the lots and the column, with a document held in a lot, and runs twice', async () => {
    const sql = body('20270214100000_fiscal_contingency_batch.rollback.sql')
    const hasTable = async (): Promise<boolean> =>
      (
        await client.query<{ found: string | null }>(
          `SELECT to_regclass('fiscal_contingency_batches')::text AS found`
        )
      ).rows[0]?.found !== null
    const guardNamesColumn = async (): Promise<boolean> =>
      (
        await client.query<{ named: boolean }>(
          `SELECT prosrc LIKE '%batch_id%' AS named FROM pg_proc WHERE proname = 'fiscal_document_guard'`
        )
      ).rows[0]?.named === true
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_contingencies (id, organization_id, provider_id, environment, status, origin, reason, event_code, started_at, ended_at, reported_at, window_ends_at, updated_at)
         VALUES ('rb-c', 'o', 'p', 'sandbox', 'reported', 'user', 'r', 'rb-event', now(), now(), now(), now(), now())`
      )
      await client.query(
        `INSERT INTO fiscal_contingency_batches (id, organization_id, contingency_id, sequence, send_id, document_count, updated_at)
         VALUES ('rb-b', 'o', 'rb-c', 1, 'rb-send', 1, now())`
      )
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, sequence_number, document_type, status, provider_id, environment,
           issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, contingency_id, batch_id, updated_at)
         VALUES ('rb-doc-b', 'o', 's', 'od', 987654322, 'pending', 'queued', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, 'rb-c', 'rb-b', now())`
      )
      expect(await hasTable()).toBe(true)
      expect(await guardNamesColumn()).toBe(true)
      // With a lot and a document held in it, it REFUSES, with the counts, and drops nothing
      await refuses(sql, /contingency lot exists \(1 lot\(s\), 1 document\(s\) held in one\)/u)
      // The lot and the held document are two legs of the guard and each refuses on its own
      await client.query('SAVEPOINT legs')
      await client.query(`UPDATE fiscal_documents SET batch_id = NULL WHERE id = 'rb-doc-b'`)
      await refuses(sql, /\(1 lot\(s\), 0 document\(s\) held in one\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      await client.query('DELETE FROM fiscal_contingency_batches WHERE id = ANY($1)', [['rb-b']])
      await refuses(sql, /\(0 lot\(s\), 1 document\(s\) held in one\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      expect(await hasTable()).toBe(true)
      expect(await hasColumn('fiscal_documents', 'batch_id')).toBe(true)
      // The lot moved out and the document freed, the rollback runs and the document stays
      await client.query(`UPDATE fiscal_documents SET batch_id = NULL WHERE id = 'rb-doc-b'`)
      await client.query('DELETE FROM fiscal_contingency_batches WHERE id = ANY($1)', [['rb-b']])
      await client.query(sql)
      expect(await hasColumn('fiscal_documents', 'batch_id')).toBe(false)
      expect(await hasTable()).toBe(false)
      expect(await guardNamesColumn()).toBe(false)
      // The row stays: only the lot goes with the column
      expect(
        (await client.query(`SELECT 1 FROM fiscal_documents WHERE id = 'rb-doc-b'`)).rowCount
      ).toBe(1)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the invoice of an excluded subject: with no such invoice it takes the column, the checks and the index away, gives order_id its
  // NOT NULL again and the guard and the scope trigger their former forms, and runs a second time on the result; with ONE such invoice it refuses on
  // purpose (a fiscal document is legal evidence and is never dropped) and changes nothing. Rows are written with the triggers off for the
  // transaction, never committed.
  it('20270223100000_fiscal_purchase_document.rollback.sql refuses while an invoice of an excluded subject exists, and runs twice when none does', async () => {
    const sql = body('20270223100000_fiscal_purchase_document.rollback.sql')
    const namesPurchase = async (fn: string): Promise<boolean> =>
      (
        await client.query<{ named: boolean }>(
          `SELECT prosrc LIKE '%purchase%' AS named FROM pg_proc WHERE proname = $1`,
          [fn]
        )
      ).rows[0]?.named === true
    const orderRequired = async (): Promise<boolean> =>
      (
        await client.query<{ required: boolean }>(
          `SELECT attnotnull AS required FROM pg_attribute WHERE attrelid = to_regclass('fiscal_documents') AND attname = 'order_id'`
        )
      ).rows[0]?.required === true
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      expect(await hasColumn('fiscal_documents', 'purchase_id')).toBe(true)
      expect(await namesPurchase('fiscal_document_guard')).toBe(true)
      expect(await namesPurchase('check_fiscal_document_scope')).toBe(true)
      expect(await orderRequired()).toBe(false)
      await client.query('SAVEPOINT with_invoice')
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, purchase_id, kind, sequence_number, document_type, status, provider_id,
           environment, issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, updated_at)
         VALUES ('rb-doc-p', 'o', 's', NULL, 'rb-purchase', 'purchase', 987654323, 'pending', 'queued', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, now())`
      )
      await expect(client.query(sql)).rejects.toThrow(/legal evidence/)
      await client.query('ROLLBACK TO SAVEPOINT with_invoice')
      // Nothing was touched by the refusal
      expect(await hasColumn('fiscal_documents', 'purchase_id')).toBe(true)
      await client.query(sql)
      expect(await hasColumn('fiscal_documents', 'purchase_id')).toBe(false)
      expect(await namesPurchase('fiscal_document_guard')).toBe(false)
      expect(await namesPurchase('check_fiscal_document_scope')).toBe(false)
      expect(await orderRequired()).toBe(true)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the substitute invoice of an excluded subject: with ONE such invoice (a purchase document that names the one it replaces) it
  // refuses on purpose and changes nothing; with none it gives the check, the index and the scope trigger their former forms and runs a second
  // time on the result. Rows are written with the triggers off for the transaction, never committed.
  it('20270310100000_fiscal_purchase_replace_first.rollback.sql refuses while a substitute invoice exists, and runs twice when none does', async () => {
    const sql = body('20270310100000_fiscal_purchase_replace_first.rollback.sql')
    const hasIndex = async (name: string): Promise<boolean> =>
      (await client.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', [name])).rowCount === 1
    const allowsSubstitute = async (): Promise<boolean> =>
      (
        await client.query<{ allows: boolean }>(
          `SELECT pg_get_constraintdef(oid) LIKE '%purchase%' AS allows FROM pg_constraint WHERE conname = 'chk_fiscal_documents_replaces_only_sale'`
        )
      ).rows[0]?.allows === true
    const indexDef = async (name: string): Promise<string> =>
      (
        await client.query<{ def: string }>(
          'SELECT indexdef AS def FROM pg_indexes WHERE indexname = $1',
          [name]
        )
      ).rows[0]?.def ?? ''
    const triggerChecksSubstitute = async (): Promise<boolean> =>
      (
        await client.query<{ named: boolean }>(
          `SELECT prosrc LIKE '%same purchase%' AS named FROM pg_proc WHERE proname = 'check_fiscal_document_scope'`
        )
      ).rows[0]?.named === true
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      expect(await hasIndex('uq_fiscal_documents_live_purchase_replacement')).toBe(true)
      expect(await indexDef('uq_fiscal_documents_live_purchase')).toContain('replaces_document_id')
      expect(await allowsSubstitute()).toBe(true)
      expect(await triggerChecksSubstitute()).toBe(true)
      await client.query('SAVEPOINT with_substitute')
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, purchase_id, replaces_document_id, kind, sequence_number, document_type, status,
           provider_id, environment, issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, updated_at)
         VALUES ('rb-doc-s', 'o', 's', NULL, 'rb-purchase', 'rb-doc-o', 'purchase', 987654324, 'pending', 'queued', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, now())`
      )
      await expect(client.query(sql)).rejects.toThrow(/legal evidence/)
      await client.query('ROLLBACK TO SAVEPOINT with_substitute')
      // Nothing was touched by the refusal
      expect(await hasIndex('uq_fiscal_documents_live_purchase_replacement')).toBe(true)
      await client.query(sql)
      expect(await hasIndex('uq_fiscal_documents_live_purchase_replacement')).toBe(false)
      expect(await hasIndex('uq_fiscal_documents_live_purchase')).toBe(true)
      // The index of the live invoice of a record has the predicate it had before the migration: it counts the substitutes too
      expect(await indexDef('uq_fiscal_documents_live_purchase')).not.toContain(
        'replaces_document_id'
      )
      expect(await allowsSubstitute()).toBe(false)
      expect(await triggerChecksSubstitute()).toBe(false)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the give-up of a refused invoice of an excluded subject: with ONE document given up (or only its evidence) it refuses on purpose
  // and changes nothing; with none it takes the status, the function, the table and the door away, gives the guard, the indexes and the triggers
  // their former bodies, and runs a second time on the result. Rows are written with the triggers off for the transaction, never committed.
  it('20270327100000_fiscal_purchase_abandon.rollback.sql refuses while a document is given up, and runs twice when none is', async () => {
    const sql = body('20270327100000_fiscal_purchase_abandon.rollback.sql')
    const exists = async (query: string): Promise<boolean> =>
      (await client.query(query)).rowCount === 1
    const functionExists = (name: string): Promise<boolean> =>
      exists(`SELECT 1 FROM pg_proc WHERE proname = '${name}'`)
    const allowsAbandoned = async (): Promise<boolean> =>
      (
        await client.query<{ allows: boolean }>(
          `SELECT pg_get_constraintdef(oid) LIKE '%abandoned%' AS allows FROM pg_constraint WHERE conname = 'chk_fiscal_documents_status'`
        )
      ).rows[0]?.allows === true
    const indexLeavesAbandoned = async (): Promise<boolean> =>
      (
        await client.query<{ def: string }>(
          `SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'uq_fiscal_documents_live_purchase'`
        )
      ).rows[0]?.def.includes('abandoned') === true
    const indexDefOf = async (name: string): Promise<string> =>
      (
        await client.query<{ def: string }>(
          'SELECT indexdef AS def FROM pg_indexes WHERE indexname = $1',
          [name]
        )
      ).rows[0]?.def ?? ''
    const routineSource = async (name: string): Promise<string> =>
      (
        await client.query<{ prosrc: string }>(
          `SELECT prosrc FROM pg_proc WHERE proname = '${name}'`
        )
      ).rows[0]?.prosrc ?? ''
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      expect(await allowsAbandoned()).toBe(true)
      expect(await indexLeavesAbandoned()).toBe(true)
      expect(await functionExists('fiscal_abandon_purchase_document')).toBe(true)
      await client.query('SAVEPOINT with_abandoned')
      await client.query(
        `INSERT INTO fiscal_documents (id, organization_id, store_id, order_id, purchase_id, kind, sequence_number, document_type, status,
           provider_id, environment, issuer_snapshot, lines_snapshot, receiver_encrypted, total_cents, tax_cents, updated_at)
         VALUES ('rb-doc-ab', 'o', 's', NULL, 'rb-purchase', 'purchase', 987654330, 'pending', 'abandoned', 'simulator', 'sandbox', '{}', '{}', '\\x01', 1, 0, now())`
      )
      await expect(client.query(sql)).rejects.toThrow(/legal evidence/)
      await client.query('ROLLBACK TO SAVEPOINT with_abandoned')
      // Only the evidence, with no document in that status, refuses too
      await client.query(
        `INSERT INTO fiscal_document_abandonments (id, organization_id, document_id, purchase_id, consult_state, rejected_at, decided_by, decided_at)
         VALUES ('rb-ev', 'o', 'rb-doc-ab', 'rb-purchase', 'rejected', now(), 'u', now())`
      )
      await expect(client.query(sql)).rejects.toThrow(/legal evidence/)
      await client.query('ROLLBACK TO SAVEPOINT with_abandoned')
      // Nothing was touched by the refusals
      expect(await allowsAbandoned()).toBe(true)
      await client.query(sql)
      expect(await allowsAbandoned()).toBe(false)
      expect(await indexLeavesAbandoned()).toBe(false)
      expect(await functionExists('fiscal_abandon_purchase_document')).toBe(false)
      expect(await functionExists('fiscal_abandon_door_open')).toBe(false)
      expect(
        await exists(`SELECT 1 FROM pg_tables WHERE tablename = 'fiscal_document_abandonments'`)
      ).toBe(false)
      expect(await routineSource('fiscal_document_guard')).not.toContain('abandon')
      expect(await routineSource('guard_excluded_subject_void_live_invoice')).not.toContain(
        'abandoned'
      )
      expect(await routineSource('check_fiscal_document_scope')).not.toContain('abandoned')
      // The two indexes and the trigger of the void have the bodies they had: a refused invoice is alive again for them
      expect(await indexDefOf('uq_fiscal_documents_live_purchase_replacement')).not.toContain(
        'abandoned'
      )
      expect(await indexDefOf('uq_fiscal_documents_live_purchase_replacement')).toContain(
        'replaces_document_id IS NOT NULL'
      )
      expect(await indexDefOf('uq_fiscal_documents_live_purchase')).toContain("'voided'")
      expect(await indexDefOf('uq_fiscal_documents_replaces')).not.toContain('abandoned')
      expect(await indexDefOf('uq_fiscal_documents_replaces')).toContain(
        'replaces_document_id IS NOT NULL'
      )
      expect(await routineSource('guard_excluded_subject_void_live_invoice')).toContain(
        "status <> 'voided'"
      )
      expect(
        await exists(
          `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_fiscal_documents_not_born_abandoned'`
        )
      ).toBe(false)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the lots given up: with a lot that was only held, the first run takes the two columns away and the second finds it done; with
  // a lot that a person gave up, it FAILS and nothing changes (the record of that decision is never dropped). Rows are written with the foreign
  // keys and the triggers off for the transaction, never committed.
  describe('20270222100000_fiscal_batch_abandon.rollback.sql', () => {
    const sql = body('20270222100000_fiscal_batch_abandon.rollback.sql')
    const seed = async (status: string): Promise<void> => {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO fiscal_contingencies (id, organization_id, provider_id, environment, status, origin, reason, event_code, started_at, ended_at, reported_at, window_ends_at, updated_at)
         VALUES ('rb-ab-c', 'o', 'p', 'sandbox', 'reported', 'user', 'r', 'rb-ab-event', now(), now(), now(), now(), now())`
      )
      await client.query(
        `INSERT INTO fiscal_contingency_batches (id, organization_id, contingency_id, sequence, send_id, document_count, status, abandoned_at, abandon_reason, updated_at)
         VALUES ('rb-ab-b', 'o', 'rb-ab-c', 1, 'rb-ab-send', 1, $1, CASE WHEN $1 = 'abandoned' THEN now() END, CASE WHEN $1 = 'abandoned' THEN 'window_over' END, now())`,
        [status]
      )
    }
    it('drops the columns with a held lot and runs twice', async () => {
      await client.query('BEGIN')
      try {
        await seed('pending')
        expect(await hasColumn('fiscal_contingency_batches', 'abandoned_at')).toBe(true)
        await client.query(sql)
        expect(await hasColumn('fiscal_contingency_batches', 'abandoned_at')).toBe(false)
        expect(await hasColumn('fiscal_contingency_batches', 'abandon_reason')).toBe(false)
        expect(
          (await client.query(`SELECT 1 FROM fiscal_contingency_batches WHERE id = 'rb-ab-b'`))
            .rowCount
        ).toBe(1)
        await client.query(sql)
      } finally {
        await client.query('ROLLBACK')
      }
    })
    it('refuses to run while a lot was given up, and leaves the columns', async () => {
      await client.query('BEGIN')
      try {
        await seed('abandoned')
        await expect(client.query(sql)).rejects.toThrow(/was given up/)
      } finally {
        await client.query('ROLLBACK')
      }
      expect(await hasColumn('fiscal_contingency_batches', 'abandoned_at')).toBe(true)
    })
  })

  // The rollback of the purchases from excluded subjects drops both tables and their five functions, with their rows (nothing else refers to
  // them), and the second run finds nothing. Rows are written with the foreign keys and the triggers off for the transaction, never committed.
  it('20270215100000_excluded_subject_purchases.rollback.sql refuses while a purchase exists, drops the tables once it is moved out, and runs a second time', async () => {
    const sql = body('20270215100000_excluded_subject_purchases.rollback.sql')
    const found = async (name: string): Promise<boolean> =>
      (await client.query<{ found: string | null }>(`SELECT to_regclass($1) AS found`, [name]))
        .rows[0]?.found !== null
    const functions = async (): Promise<number> =>
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('check_excluded_subject_purchase_total', 'check_excluded_subject_purchase_lines_total', 'forbid_excluded_subject_purchase_change', 'guard_excluded_subject_purchase', 'fiscal_reseal_excluded_subject')`
        )
      ).rows[0]?.n ?? -1
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
         VALUES ('rb-esp1', 'o', 'rb-key-1', '2026-11-01', '2', decode('01' || repeat('00', 40), 'hex'), 5000, 0, 500, '1', '2', '2', '1', 'u')`
      )
      await client.query(
        `INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
         VALUES ('rb-espl1', 'o', 'rb-esp1', 1, 'flete', 'service', 5000)`
      )
      expect(await found('excluded_subject_purchases')).toBe(true)
      expect(await functions()).toBe(5)
      // With a purchase it REFUSES, with the counts, and drops nothing
      await refuses(sql, /purchases from excluded subjects exist \(1 purchase\(s\), 1 line\(s\)\)/u)
      // Each table is a leg of the guard and refuses on its own
      await client.query('SAVEPOINT legs')
      await client.query('DELETE FROM excluded_subject_purchase_lines WHERE id = ANY($1)', [
        ['rb-espl1']
      ])
      await refuses(sql, /\(1 purchase\(s\), 0 line\(s\)\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      await client.query('DELETE FROM excluded_subject_purchases WHERE id = ANY($1)', [['rb-esp1']])
      await refuses(sql, /\(0 purchase\(s\), 1 line\(s\)\)/u)
      await client.query('ROLLBACK TO SAVEPOINT legs')
      expect(await found('excluded_subject_purchases')).toBe(true)
      expect(await functions()).toBe(5)
      // The person who moved the evidence out removes it on purpose (the triggers are off in this transaction)
      await client.query('DELETE FROM excluded_subject_purchase_lines WHERE id = ANY($1)', [
        ['rb-espl1']
      ])
      await client.query('DELETE FROM excluded_subject_purchases WHERE id = ANY($1)', [['rb-esp1']])
      // The invoice of an excluded subject (20270223100000) points at the table: its own rollback goes first in a real rollback, and refuses while an
      // invoice exists. Here no invoice exists, so the dependency is removed as that rollback would
      await client.query(
        `ALTER TABLE fiscal_documents DROP CONSTRAINT IF EXISTS fiscal_documents_purchase_fkey`
      )
      // The items of the annex 5 constancia (20270226100000) point at the table too: its rollback goes first as well (with no constancia here, as above)
      // The voids of the records (20270227100000) point at the table too: its rollback goes first as well (with none here)
      // The codes the records hold (20270227100000) point at the table too, and so do the voids: that rollback goes first (none here)
      // The marks of the sellers the index could not read (20270228100000) point at it too: that rollback goes first (none decided here)
      // Its history of decisions (20270312100000) points at the marks: that rollback goes first (none here)
      await client.query('DROP TABLE IF EXISTS excluded_subject_seller_index_decisions')
      await client.query('DROP TABLE IF EXISTS excluded_subject_seller_index_marks')
      await client.query('DROP TABLE IF EXISTS excluded_subject_document_codes')
      await client.query('DROP TABLE IF EXISTS excluded_subject_purchase_voids')
      await client.query('DROP TABLE IF EXISTS fiscal_annex_export_purchase_items')
      await client.query(sql)
      expect(await found('excluded_subject_purchases')).toBe(false)
      expect(await found('excluded_subject_purchase_lines')).toBe(false)
      expect(await functions()).toBe(0)
      await client.query(sql)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the blind index of the sellers: the column, its check and index and the function go, the guard is the one of 20270215100000
  // again, a row with a hash loses only the hash, and the second run finds it done
  it('20270225100000_excluded_subject_seller_index.rollback.sql drops the hash and restores the guard, with a row, and runs a second time', async () => {
    const sql = body('20270225100000_excluded_subject_seller_index.rollback.sql')
    const column = async (): Promise<number> =>
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'excluded_subject_purchases' AND column_name = 'seller_document_hash'`
        )
      ).rows[0]?.n ?? -1
    const indexer = async (): Promise<number> =>
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'fiscal_index_excluded_subject'`
        )
      ).rows[0]?.n ?? -1
    const guardMentionsHash = async (): Promise<boolean> =>
      (
        await client.query<{ hit: boolean }>(
          `SELECT position('seller_document_hash' in prosrc) > 0 AS hit FROM pg_proc WHERE proname = 'guard_excluded_subject_purchase'`
        )
      ).rows[0]?.hit === true
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
         VALUES ('rb-esh1', 'o', 'rb-hash-1', '2026-11-01', '2', decode('01' || repeat('00', 40), 'hex'), 's12345678:' || repeat('a', 64), 5000, 0, 500, '1', '2', '2', '1', 'u')`
      )
      expect(await column()).toBe(1)
      expect(await indexer()).toBe(1)
      expect(await guardMentionsHash()).toBe(true)
      await client.query(sql)
      expect(await column()).toBe(0)
      expect(await indexer()).toBe(0)
      expect(await guardMentionsHash()).toBe(false)
      // The row is still there, only without the hash
      expect(
        (
          await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM excluded_subject_purchases WHERE id = 'rb-esh1'`
          )
        ).rows[0]?.n
      ).toBe(1)
      await client.query(sql)
      expect(await column()).toBe(0)
      expect(await guardMentionsHash()).toBe(false)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // The rollback of the seller's data request (DSR-seller PR 2a): it REFUSES while any request of the seller kind exists (closed ones are the evidence
  // of what was kept) or any mark was decided by a person, and changes nothing then; without them the table of marks, the three functions, the
  // columns and the checks go, a customer's request stays, and the second run finds it done
  describe('20270228100000_dsr_excluded_subject_seller_request.rollback.sql', () => {
    const sql = body('20270228100000_dsr_excluded_subject_seller_request.rollback.sql')
    const count = async (query: string): Promise<number> =>
      (await client.query<{ n: number }>(query)).rows[0]?.n ?? -1
    const columns = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'data_subject_requests' AND column_name LIKE 'seller\\_%'`
      )
    const functions = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('fiscal_flag_unreadable_seller', 'fiscal_settle_unreadable_seller', 'fiscal_claim_seller_index_alert', 'guard_seller_index_mark')`
      )
    // The guard of the rollback reads the real rows of the table, and this suite deletes nothing it does not own (the cleanup of the suites is by
    // id, owner or prefix): so a row of a seller request or a decided mark that another suite left makes these cases wrong. Say so, instead of
    // failing later with a message about the migration.
    beforeAll(async () => {
      const left = await count(
        `SELECT ((SELECT count(*) FROM data_subject_requests WHERE type = 'excluded_subject_seller')
               + (SELECT count(*) FROM excluded_subject_seller_index_marks WHERE settled_at IS NOT NULL))::int AS n`
      )
      if (left !== 0) {
        throw new Error(
          `${left} seller request(s) or decided mark(s) of another suite are in the database: they must be cleaned up by that suite`
        )
      }
    })
    const request = (id: string, status: string, hashLetter: string): Promise<unknown> =>
      client.query(
        `INSERT INTO data_subject_requests (id, organization_id, store_id, type, status, subject_type, deadline_at, seller_document_hash)
         VALUES ($1, 'o', NULL, 'excluded_subject_seller', $2, 'excluded_subject_seller', now(), 's12345678:' || repeat($3, 64))`,
        [id, status, hashLetter]
      )

    it.each(['manual_review', 'in_progress', 'completed', 'rejected'])(
      'refuses, and changes nothing, while a seller request is %s',
      async status => {
        await client.query('BEGIN')
        try {
          await client.query('SET LOCAL session_replication_role = replica')
          await request('rb-dsr-seller', status, 'a')
          await client.query('SAVEPOINT refused')
          await expect(client.query(sql)).rejects.toThrow(/archive it/)
          await client.query('ROLLBACK TO SAVEPOINT refused')
          expect(await columns()).toBe(4)
          expect(await functions()).toBe(4)
          expect(
            await count(
              `SELECT count(*)::int AS n FROM data_subject_requests WHERE id = 'rb-dsr-seller'`
            )
          ).toBe(1)
        } finally {
          await client.query('ROLLBACK')
        }
      }
    )

    it('refuses, and changes nothing, while a decision about an unreadable seller exists', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code, settled_by, settled_at, settle_reason, settled_key_id)
           VALUES ('o', 'rb-p', 'key_mismatch', 'someone', now(), 'key_lost', 's12345678')`
        )
        // The history of the decisions (20270312100000) goes first in a real rollback (nothing is in it here)
        await client.query('DROP TABLE IF EXISTS excluded_subject_seller_index_decisions')
        await client.query('SAVEPOINT refused')
        await expect(client.query(sql)).rejects.toThrow(/archive it/)
        await client.query('ROLLBACK TO SAVEPOINT refused')
        expect(await functions()).toBe(4)
        expect(
          await count(`SELECT count(*)::int AS n FROM excluded_subject_seller_index_marks`)
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the marks, the functions, the columns and the checks with rows that are not evidence, and runs a second time', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO data_subject_requests (id, organization_id, store_id, type, status, subject_type, deadline_at)
           VALUES ('rb-dsr-customer', 'o', 's', 'erasure', 'manual_review', 'customer', now())`
        )
        // A mark nobody decided is derived (the nightly sweep makes it again)
        await client.query(
          `INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code) VALUES ('o', 'rb-p', 'key_mismatch')`
        )
        expect(await columns()).toBe(4)
        expect(await functions()).toBe(4)
        // The history of the decisions (20270312100000) points at the marks: its rollback goes first (nothing is in it here)
        await client.query('DROP TABLE IF EXISTS excluded_subject_seller_index_decisions')
        await client.query(sql)
        expect(await columns()).toBe(0)
        expect(await functions()).toBe(0)
        expect(
          await count(
            `SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'chk_dsr_seller%'`
          )
        ).toBe(0)
        expect(
          await count(
            `SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'uq_dsr_seller_open'`
          )
        ).toBe(0)
        expect(
          await count(
            `SELECT (to_regclass('excluded_subject_seller_index_marks') IS NOT NULL)::int AS n`
          )
        ).toBe(0)
        expect(
          await count(
            `SELECT count(*)::int AS n FROM data_subject_requests WHERE id = 'rb-dsr-customer'`
          )
        ).toBe(1)
        await client.query(sql)
        expect(await columns()).toBe(0)
        expect(await functions()).toBe(0)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the kinds of evidence of an invalidation: with no file of the new kinds the check goes back to the five kinds and the
  // second run finds it done; with one, the first run FAILS and nothing changes (the files a receiver was owed are never deleted).
  // The history of the decisions about the unreadable sellers is evidence: the rollback REFUSES while it holds a row; with none it gives the function
  // its old body, drops the table and the function of its triggers, and runs a second time on the result.
  describe('20270312100000_seller_index_decision_history.rollback.sql', () => {
    const sql = body('20270312100000_seller_index_decision_history.rollback.sql')
    const count = async (query: string): Promise<number> =>
      (await client.query<{ n: number }>(query)).rows[0]?.n ?? -1
    const writesHistory = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'fiscal_settle_unreadable_seller' AND prosrc LIKE '%excluded_subject_seller_index_decisions%'`
      )
    const table = (): Promise<number> =>
      count(`SELECT (to_regclass('excluded_subject_seller_index_decisions') IS NOT NULL)::int AS n`)
    // The guards read the rows of every organization: a decision, a seller request or a decided mark that another suite left makes the cases wrong
    // (the one of 20270228100000 reads the last two). Say so
    beforeAll(async () => {
      const left = await count(
        `SELECT ((SELECT count(*) FROM excluded_subject_seller_index_decisions)
               + (SELECT count(*) FROM data_subject_requests WHERE type = 'excluded_subject_seller')
               + (SELECT count(*) FROM excluded_subject_seller_index_marks WHERE settled_at IS NOT NULL))::int AS n`
      )
      if (left !== 0) {
        throw new Error(
          `${left} decision(s), seller request(s) or decided mark(s) of another suite are in the database: they must be cleaned up by that suite`
        )
      }
    })

    it('is refused by the rollback of 20270228100000 while the history exists (it goes first)', async () => {
      const older = body('20270228100000_dsr_excluded_subject_seller_request.rollback.sql')
      await client.query('BEGIN')
      try {
        await expect(client.query(older)).rejects.toThrow(/roll back 20270312100000 first/)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('refuses, and changes nothing, while the history holds a decision', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO excluded_subject_seller_index_decisions (id, organization_id, purchase_id, key_id, reason, decided_by, decided_at)
           VALUES ('rb-d1', 'o', 'rb-p', 's12345678', 'key_lost', 'someone', now())`
        )
        await client.query('SAVEPOINT refused')
        await expect(client.query(sql)).rejects.toThrow(/archive it/)
        await client.query('ROLLBACK TO SAVEPOINT refused')
        expect(await table()).toBe(1)
        expect(await writesHistory()).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    // The backfill of the migration, run as written in the file (the statement is cut out of it) over marks that were decided in the form the function
    // writes and one fixed by hand with free text: the first is copied as it is, the second becomes `legacy_reason`, and nothing stops the migration
    it('copies the decided marks to the history and gives a free-text reason the code `legacy_reason`', async () => {
      const migration = readFileSync(
        join(
          __dirname,
          '../../libs/core/database/prisma/migrations/20270312100000_seller_index_decision_history/migration.sql'
        ),
        'utf8'
      )
      const start = migration.indexOf('INSERT INTO excluded_subject_seller_index_decisions')
      const backfill = migration.slice(
        start,
        migration.indexOf('settled_at IS NOT NULL;', start) + 'settled_at IS NOT NULL;'.length
      )
      expect(start).toBeGreaterThan(-1)
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO excluded_subject_seller_index_marks (organization_id, purchase_id, failure_code, settled_by, settled_at, settle_reason, settled_key_id)
           VALUES ('rb-bf', 'p-ok', 'key_mismatch', 'u1', now(), 'key_lost', 's12345678'),
                  ('rb-bf', 'p-odd', 'key_mismatch', 'u2', now(), 'Key lost, by hand!', 's12345678'),
                  ('rb-bf', 'p-open', 'key_mismatch', NULL, NULL, NULL, NULL)`
        )
        await client.query(backfill)
        const rows = await client.query<{ purchase_id: string; reason: string }>(
          `SELECT purchase_id, reason FROM excluded_subject_seller_index_decisions WHERE organization_id = 'rb-bf' ORDER BY purchase_id`
        )
        expect(rows.rows).toEqual([
          { purchase_id: 'p-odd', reason: 'legacy_reason' },
          { purchase_id: 'p-ok', reason: 'key_lost' }
        ])
      } finally {
        await client.query('ROLLBACK')
      }
    })

    // A settle in flight holds the marks and waits for the history: the rollback takes the marks FIRST (it waits for the settle to end), never the
    // history first (a deadlock). Only the guard block is run (cut out of the script): the later `DROP TABLE` would also wait for a holder of the
    // marks (dropping the foreign key takes a lock on the referenced table), so the whole script would hide a missing lock. With the lock line
    // of the marks gone the block ends and nothing times out
    it('waits for a holder of the marks before it takes the history (the order of the settle)', async () => {
      const start = sql.indexOf('DO $guard$')
      expect(start).toBeGreaterThan(-1)
      const guard = sql.slice(
        start,
        sql.indexOf('$guard$;', start + 'DO $guard$'.length) + '$guard$;'.length
      )
      const holder = new pg.Client({ connectionString: connectionUrls().owner })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('LOCK TABLE excluded_subject_seller_index_marks IN ROW EXCLUSIVE MODE')
        await client.query('BEGIN')
        try {
          await client.query("SET LOCAL lock_timeout = '300ms'")
          await expect(client.query(guard)).rejects.toMatchObject({ code: '55P03' })
        } finally {
          await client.query('ROLLBACK')
        }
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined)
        await holder.end()
      }
    })

    it('gives the function its old body and drops the table and the function of its triggers, and runs a second time', async () => {
      await client.query('BEGIN')
      try {
        expect(await writesHistory()).toBe(1)
        await client.query(sql)
        expect(await table()).toBe(0)
        expect(await writesHistory()).toBe(0)
        expect(
          await count(
            `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'fiscal_settle_unreadable_seller'`
          )
        ).toBe(1)
        expect(
          await count(
            `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'forbid_seller_index_decision_change'`
          )
        ).toBe(0)
        await client.query(sql)
        expect(await table()).toBe(0)
        expect(await writesHistory()).toBe(0)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  describe('20270216100000_fiscal_void_evidence_kinds.rollback.sql', () => {
    const sql = body('20270216100000_fiscal_void_evidence_kinds.rollback.sql')
    const checkKinds = async (): Promise<string> =>
      (
        await client.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_media_fiscal_evidence'`
        )
      ).rows[0]?.def ?? ''
    it('puts the check back to five kinds and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        expect(await checkKinds()).toContain('void_dte_file')
        await client.query(sql)
        const after = await checkKinds()
        expect(after).not.toContain('void_dte_file')
        expect(after).not.toContain('void_representation')
        expect(after).toContain('dte_file')
        await client.query(sql)
        expect(await checkKinds()).toBe(after)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('fails, and changes nothing, while a file of the new kinds exists', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await client.query(
          `INSERT INTO media (id, store_id, purpose, fiscal_document_id, fiscal_evidence_kind, key, filename, content_type, file_size)
           VALUES ('rb-m', 's', 'fiscal_evidence', 'rb-doc', 'void_representation', 'rb/void-key', 'f.pdf', 'application/pdf', 1)`
        )
        const before = await checkKinds()
        await client.query('SAVEPOINT rollback_try')
        await expect(client.query(sql)).rejects.toThrow(/chk_media_fiscal_evidence/)
        await client.query('ROLLBACK TO SAVEPOINT rollback_try')
        expect(await checkKinds()).toBe(before)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the subject of a delivery: with only deliveries of documents, the first run takes the guard, the function, the checks and the
  // column away and puts the key of the document back; the second finds it done. With a delivery of an invalidation it FAILS and changes nothing.
  describe('20270219100000_fiscal_delivery_void_subject.rollback.sql', () => {
    const sql = body('20270219100000_fiscal_delivery_void_subject.rollback.sql')
    const count = async (query: string): Promise<number> =>
      (await client.query(query)).rowCount ?? 0
    const hasTrigger = (): Promise<number> =>
      count(
        `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_fiscal_delivery_guard' AND NOT tgisinternal`
      )
    const hasFunction = (): Promise<number> =>
      count(`SELECT 1 FROM pg_proc WHERE proname = 'fiscal_delivery_guard'`)
    const hasIndex = (name: string): Promise<number> =>
      count(
        `SELECT 1 FROM pg_indexes WHERE tablename = 'fiscal_deliveries' AND indexname = '${name}'`
      )
    const workerCanUpdate = async (): Promise<boolean> =>
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('platform_worker', 'fiscal_deliveries', 'UPDATE') AS ok`
        )
      ).rows[0]?.ok === true
    const insert = (id: string, document: string, subject: string): Promise<unknown> =>
      client.query(
        `INSERT INTO fiscal_deliveries (id, organization_id, store_id, document_id, order_id, subject, status, route, reason)
         VALUES ($1, 'o', 's', $2, 'od', $3, 'not_sent', 'none', 'no_channel')`,
        [id, document, subject]
      )

    it('takes the guard, the function and the subject away, keeps the rows, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-s1', 'rb-sd1', 'document')
        // The migration took UPDATE from the worker
        expect(await workerCanUpdate()).toBe(false)
        expect(await hasTrigger()).toBe(1)
        expect(await hasFunction()).toBe(1)
        expect(await hasIndex('fiscal_deliveries_document_id_subject_key')).toBe(1)
        await client.query(sql)
        expect(await hasColumn('fiscal_deliveries', 'subject')).toBe(false)
        expect(await hasTrigger()).toBe(0)
        expect(await hasFunction()).toBe(0)
        expect(await hasIndex('fiscal_deliveries_document_id_subject_key')).toBe(0)
        expect(await hasIndex('fiscal_deliveries_document_id_key')).toBe(1)
        expect(await count(`SELECT 1 FROM fiscal_deliveries WHERE id = 'rb-s1'`)).toBe(1)
        // The worker holds UPDATE on the table again, as before the migration
        expect(await workerCanUpdate()).toBe(true)
        await client.query(sql)
        expect(await workerCanUpdate()).toBe(true)
        expect(await hasIndex('fiscal_deliveries_document_id_key')).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('fails, and changes nothing, while the delivery of an invalidation exists', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-s2', 'rb-sd2', 'document')
        await insert('rb-s3', 'rb-sd2', 'void')
        await client.query('SAVEPOINT rollback_try')
        await expect(client.query(sql)).rejects.toThrow(/delivery of an invalidation/)
        await client.query('ROLLBACK TO SAVEPOINT rollback_try')
        expect(await hasColumn('fiscal_deliveries', 'subject')).toBe(true)
        expect(await hasTrigger()).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The rollback of the dismissal of a failed posting: with no dismissal it takes the guard, the index and the columns away and runs a second
  // time on the result (the columns are gone, so it does not read them); with a dismissal it REFUSES and changes nothing (who dismissed, when
  // and why is the record of an accounting decision).
  describe('20270320100000_finance_posting_failure_dismissal.rollback.sql', () => {
    const sql = body('20270320100000_finance_posting_failure_dismissal.rollback.sql')
    // The suites share the database and run one at a time: a dismissal that another one left committed would make the script refuse in
    // the first case, so it is said here and not hidden by a delete (a dismissal is a record that nobody deletes)
    beforeAll(async () => {
      const held = await client.query<{ held: string }>(
        `SELECT count(*) AS held FROM finance_posting_failures WHERE dismissed_at IS NOT NULL`
      )
      if (Number(held.rows[0]?.held) !== 0) {
        throw new Error(
          'finance_posting_failures holds a dismissal that an earlier suite left: its cleanup is incomplete'
        )
      }
    })
    const count = async (query: string): Promise<number> =>
      (await client.query(query)).rowCount ?? 0
    const hasTrigger = (): Promise<number> =>
      count(
        `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_finance_posting_failures_dismissal' AND NOT tgisinternal`
      )
    const hasFunction = (): Promise<number> =>
      count(`SELECT 1 FROM pg_proc WHERE proname = 'guard_finance_posting_failure_dismissal'`)
    const insert = (id: string, dismissed: boolean): Promise<unknown> =>
      client.query(
        dismissed
          ? `INSERT INTO finance_posting_failures (id, organization_id, source_type, source_id, event_kind, reason, resolved_at,
               dismissed_at, dismissed_by_user_id, dismissed_reason, updated_at)
             VALUES ($1, 'o', 'order', $1, 'sale', 'payment_refunded', now(), now(), 'u', 'refunded in full', now())`
          : `INSERT INTO finance_posting_failures (id, organization_id, source_type, source_id, event_kind, reason, updated_at)
             VALUES ($1, 'o', 'order', $1, 'sale', 'payment_refunded', now())`,
        [id]
      )

    it('takes the guard and the columns away, keeps the rows, and runs a second time on the result', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-f1', false)
        expect(await hasTrigger()).toBe(1)
        expect(await hasColumn('finance_posting_failures', 'dismissed_at')).toBe(true)
        await client.query(sql)
        expect(await hasTrigger()).toBe(0)
        expect(await hasFunction()).toBe(0)
        expect(await hasColumn('finance_posting_failures', 'dismissed_at')).toBe(false)
        expect(await hasColumn('finance_posting_failures', 'dismissed_reason')).toBe(false)
        expect(await count(`SELECT 1 FROM finance_posting_failures WHERE id = 'rb-f1'`)).toBe(1)
        await client.query(sql)
        expect(await hasColumn('finance_posting_failures', 'dismissed_at')).toBe(false)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('refuses while a failure was dismissed, and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-f2', true)
        await client.query('SAVEPOINT rollback_try')
        await expect(client.query(sql)).rejects.toThrow(/holds a dismissed failure/)
        await client.query('ROLLBACK TO SAVEPOINT rollback_try')
        expect(await hasTrigger()).toBe(1)
        expect(await hasColumn('finance_posting_failures', 'dismissed_reason')).toBe(true)
        expect(
          await count(
            `SELECT 1 FROM finance_posting_failures WHERE id = 'rb-f2' AND dismissed_at IS NOT NULL`
          )
        ).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The version of a file is the only place that says which columns it holds once a format has a second version: the rollback refuses then
  // and leaves the column, and drops it while every file is still version 1 (or none)
  describe('20270324100000_exports_format_version.rollback.sql', () => {
    const sql = body('20270324100000_exports_format_version.rollback.sql')
    const insert = async (id: string, version: number | null): Promise<void> => {
      await client.query(
        `INSERT INTO exports (id, store_id, requested_by, type, format, expires_at, format_version)
         VALUES ($1, 'rb-store', 'rb-user', 'orders', 'csv', now() + interval '1 day', $2)`,
        [id, version]
      )
    }

    it('refuses while a file names a version above 1, and changes nothing', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-x2', 2)
        await client.query('SAVEPOINT rollback_try')
        await expect(client.query(sql)).rejects.toThrow(/holds a version above 1/)
        await client.query('ROLLBACK TO SAVEPOINT rollback_try')
        expect(await hasColumn('exports', 'format_version')).toBe(true)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('drops the column while every file is version 1 or has none', async () => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL session_replication_role = replica')
        await insert('rb-x3', 1)
        await insert('rb-x4', null)
        await client.query(sql)
        expect(await hasColumn('exports', 'format_version')).toBe(false)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })

  // The erasure of a seller after the retention (DSR-seller PR 3): an erased seller cannot come back, so the rollback REFUSES while ONE row is erased
  // and changes nothing; with none it drops the functions, the door, the date and its check, restores the shape check and the guard of the index, and
  // runs a second time on the result.
  describe('20270326100000_seller_erase_after_retention.rollback.sql', () => {
    const sql = body('20270326100000_seller_erase_after_retention.rollback.sql')
    const count = async (query: string): Promise<number> =>
      (await client.query<{ n: number }>(query)).rows[0]?.n ?? -1
    const column = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'excluded_subject_purchases' AND column_name = 'seller_erased_at'`
      )
    const functions = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('fiscal_erase_seller_after_retention', 'fiscal_seller_erase_due_hashes', 'fiscal_seller_erase_door_open')`
      )
    const guardKnowsErasure = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'guard_excluded_subject_purchase' AND prosrc LIKE '%fiscal_seller_erase_door_open%'`
      )
    const shapeAllowsErased = (): Promise<number> =>
      count(
        `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'chk_excluded_subject_purchases_seller' AND pg_get_constraintdef(oid) LIKE '%seller_erased_at%'`
      )
    const erasedRow = async (): Promise<void> => {
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, seller_erased_at, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
         VALUES ('rb-erased', 'rb-org', 'rb-erased', '2010-01-01', '13', '\\x', NULL, now(), 1, 0, 0, '1', '2', '2', '1', 'rb')`
      )
    }
    beforeAll(async () => {
      const left = await count(
        `SELECT count(*)::int AS n FROM excluded_subject_purchases WHERE seller_erased_at IS NOT NULL`
      )
      if (left !== 0) {
        throw new Error(
          `${left} erased seller(s) of another suite are in the database: that suite must clean them up`
        )
      }
    })

    it('refuses, and changes nothing, while a seller is erased', async () => {
      await client.query('BEGIN')
      try {
        await erasedRow()
        await client.query('SAVEPOINT refused')
        await expect(client.query(sql)).rejects.toThrow(/decide it on purpose/)
        await client.query('ROLLBACK TO SAVEPOINT refused')
        expect(await column()).toBe(1)
        expect(await functions()).toBe(3)
        expect(await guardKnowsErasure()).toBe(1)
        expect(await shapeAllowsErased()).toBe(1)
      } finally {
        await client.query('ROLLBACK')
      }
    })

    it('with no erased seller drops the functions and the column, restores the shape check and the guard, and runs a second time', async () => {
      await client.query('BEGIN')
      try {
        expect(await column()).toBe(1)
        await client.query(sql)
        expect(await column()).toBe(0)
        expect(await functions()).toBe(0)
        expect(await guardKnowsErasure()).toBe(0)
        expect(await shapeAllowsErased()).toBe(0)
        // The guard of the index is still there and still refuses a change by hand
        expect(
          await count(
            `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'guard_excluded_subject_purchase' AND prosrc LIKE '%fiscal_reseal_door_open%'`
          )
        ).toBe(1)
        await client.query(sql)
        expect(await column()).toBe(0)
      } finally {
        await client.query('ROLLBACK')
      }
    })
  })
})

// The seven guards that refuse a rollback count rows under a lock: a writer that slips a row in after the count would be dropped by the
// statements that follow. Each guard is run alone (its DO block, in an open transaction, never committed) on one connection, and a second raw
// connection tries to write to each table the guard counts: the write must wait for the lock and give up by its own lock_timeout. A guard without
// its LOCK lets the write through and the case fails. The rest of the rollback is not run on purpose: a DROP COLUMN takes a stronger lock and would hide a missing one.
const GUARDED = [
  ['20270208100000_fiscal_delivery_by_hand.rollback.sql', ['fiscal_deliveries']],
  ['20270210100000_fiscal_void_event_code.rollback.sql', ['fiscal_documents']],
  ['20270213100000_fiscal_void_event.rollback.sql', ['fiscal_documents']],
  [
    '20270214100000_fiscal_contingency_batch.rollback.sql',
    ['fiscal_contingency_batches', 'fiscal_documents']
  ],
  [
    '20270215100000_excluded_subject_purchases.rollback.sql',
    ['excluded_subject_purchase_lines', 'excluded_subject_purchases']
  ],
  [
    '20270218100000_fiscal_annex_export_constancy.rollback.sql',
    ['fiscal_annex_export_items', 'fiscal_annex_exports']
  ],
  [
    '20270221100000_orders_exchange_credit_mode.rollback.sql',
    ['fiscal_documents', 'journal_entries', 'orders']
  ]
] as const

const guardOf = (file: string): string => {
  const found = /DO \$guard\$[\s\S]*?\$guard\$;/u.exec(body(file))
  if (found === null) throw new Error(`${file} has no guard`)
  return found[0]
}

describe('The guards of the rollbacks lock what they count', () => {
  it('takes the locks of every guard in one fixed order, so two of them never wait on each other', () => {
    const all = GUARDED.map(([file]) =>
      [...guardOf(file).matchAll(/LOCK TABLE public\.(\w+) IN SHARE ROW EXCLUSIVE MODE/gu)].map(
        match => match[1] ?? ''
      )
    )
    // Each guard locks exactly the tables it counts, in the order of the names (C order)
    GUARDED.forEach(([, tables], index) => {
      expect(all[index]).toEqual([...tables].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    })
  })

  it('gives up waiting for a writer instead of holding its locks for ever', () => {
    for (const [file] of GUARDED) {
      expect(body(file)).toMatch(/SET LOCAL lock_timeout = '\d+s';[\s\S]*DO \$guard\$/u)
    }
  })

  describe.each(GUARDED)('%s', (file, tables) => {
    let guard: pg.Client
    let writer: pg.Client
    beforeAll(async () => {
      guard = new pg.Client({ connectionString: connectionUrls().owner })
      writer = new pg.Client({ connectionString: connectionUrls().owner })
      await Promise.all([guard.connect(), writer.connect()])
    })
    afterAll(async () => {
      await Promise.all([guard.end(), writer.end()])
    })

    it.each(tables)('makes a write to %s wait', async table => {
      await guard.query('BEGIN')
      try {
        // The guard waits for any lock another suite holds on these tables: a bound turns a hang into an error
        await guard.query(`SET LOCAL lock_timeout = '10s'`)
        await guard.query(guardOf(file))
        await writer.query('BEGIN')
        try {
          // A short lock_timeout turns the wait into an error the case can read. The INSERT takes its lock when it is planned, whatever rows it writes
          await writer.query(`SET LOCAL lock_timeout = '300ms'`)
          await expect(
            writer.query(`INSERT INTO ${table} SELECT * FROM ${table} WHERE false`)
          ).rejects.toMatchObject({ code: '55P03' })
        } finally {
          await writer.query('ROLLBACK')
        }
      } finally {
        await guard.query('ROLLBACK')
      }
    })
  })
})
