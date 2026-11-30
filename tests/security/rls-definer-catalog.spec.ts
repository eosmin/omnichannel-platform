import pg from 'pg'

import { connectionUrls, DatabaseRoles } from '@platform/core/database-testing'

// Every SECURITY DEFINER function of the database, read from the catalog (not from a list of migrations), against a CLOSED list of who
// may call it. The per-function specs fix each function they know; this one is the net for the next one: a definer function that is
// added with no entry here, that keeps EXECUTE for PUBLIC, that is granted to a role it should not be, that does not fix its search_path
// with pg_temp last, or that is owned by a login role of the application, fails the suite until it is reviewed and listed.
// (`pnpm validate:definer` reads the migrations for the search_path only; it does not look at grants.)
// The audit of the activation of RLS (area 5, findings D2 and D3) is the origin of this file.

const APP = DatabaseRoles.APP
const WORKER = DatabaseRoles.WORKER
// A trigger function cannot be called with SELECT: its EXECUTE is the default one, only its search_path and owner are checked
const TRIGGER = 'trigger'

// function name -> the roles that hold EXECUTE (besides its owner). Add a function here in the PR that creates it, with the reason.
const DEFINER_FUNCTIONS: Readonly<Record<string, readonly string[] | typeof TRIGGER>> = {
  // finance ledger: write as the owner of the tables on behalf of the triggers
  advance_finance_head: TRIGGER,
  // the code of the electronic document a record of a purchase from an excluded subject holds (D20b-3): a trigger writes the table, nobody else
  hold_excluded_subject_document_code: TRIGGER,
  release_excluded_subject_document_code: TRIGGER,
  // a void and an invoice of the same record never coexist (D20b-3): two triggers that read across the stores and write nothing
  guard_excluded_subject_void_live_invoice: TRIGGER,
  guard_excluded_subject_invoice_of_voided_record: TRIGGER,
  apply_journal_line_to_balance: TRIGGER,
  // binds the row of what a remittance cleared to its line and to the entry of its confirmation (4B.8b-2c): reads, writes nothing
  check_cod_remittance_line_settlement: TRIGGER,
  // binds a surplus hold to the confirmed line it is of, to the cap of the connection and to the store (4B.8b-2c PR5): reads, writes nothing
  check_cod_surplus_hold_bound: TRIGGER,
  // THE decision of a surplus hold, the one change the application roles cannot make with a statement of their own: the api decides, and the worker closes (the void
  // of a remittance runs in the api; the worker holds it for the sweep that may close what a lost job left)
  decide_cod_surplus_hold: [APP, WORKER],
  // the purge of the audit trail: the worker only
  purge_audit_logs: [WORKER],
  // resolvers that find their store before any context exists
  rls_resolve_channel_connection: [APP, WORKER],
  resolve_widget_site: [APP, WORKER],
  resolve_plugin_installation: [APP, WORKER],
  resolve_api_key: [APP, WORKER],
  resolve_carrier_connection: [APP, WORKER],
  lookup_plugin_status_of_key: [APP, WORKER],
  // the public data request flow (Step 7.2-H1): the store of a public key and the request that waits for a token
  resolve_dsr_store: [APP, WORKER],
  resolve_dsr_verification: [APP, WORKER],
  resolve_dsr_export_download: [APP, WORKER],
  // the api only
  rls_store_tables_with_rows: [APP],
  rls_take_disconnected_connection: [APP],
  rls_transfer_line_store_ids: [APP],
  rls_plugin_foreign_owner: [APP],
  rls_search_messages: [APP],
  rls_search_messages_typed: [APP],
  rls_search_customers: [APP],
  rls_search_orders: [APP],
  rls_search_products: [APP],
  rls_search_product_matches: [APP],
  // the api and the worker (the exports run per page in the context of a store)
  rls_search_customer_list: [APP, WORKER],
  rls_count_customer_list: [APP, WORKER],
  rls_search_order_customers: [APP, WORKER],
  rls_list_remote_channel_plugins: [APP, WORKER],
  // the lists and sweeps of the worker, across stores: the worker only
  rls_list_enabled_scheduled_reports: [WORKER],
  rls_list_shipment_poll_targets: [WORKER],
  rls_list_benefit_close_targets: [WORKER],
  rls_list_pickup_targets: [WORKER],
  rls_list_active_channel_connections: [WORKER],
  rls_list_users_with_pending_email: [WORKER],
  rls_list_pickups_pending_stale: [WORKER],
  rls_list_pickups_count_behind: [WORKER],
  rls_audit_oldest_before: [WORKER],
  rls_audit_count_between: [WORKER],
  rls_audit_logs_for_cold_export: [WORKER],
  rls_list_avatar_media: [WORKER],
  rls_list_orphan_avatars: [WORKER],
  rls_clear_orphan_avatar: [WORKER],
  rls_avatar_media_keys: [WORKER],
  // the re-seal of a rotation of the credentials key (Step 7.3-S11b): swaps the two sealed columns of a fiscal document, the worker only
  fiscal_reseal_document: [WORKER],
  // Swaps the sealed event of one voided document by compare-and-swap, through the door of the guard (D13b-2b-1)
  fiscal_reseal_void_event: [WORKER],
  // Swaps the sealed seller of one purchase from an excluded subject by compare-and-swap, through the door of its guard (D20b)
  fiscal_reseal_excluded_subject: [WORKER],
  // Sets the blind index of the seller of one purchase from an excluded subject by compare-and-swap, through the same door (Step 7.2)
  fiscal_index_excluded_subject: [WORKER],
  // The erasure of the seller when the retention of their purchases ends, and the cheap list of the due ones (DSR-seller PR 3)
  fiscal_erase_seller_after_retention: [WORKER],
  fiscal_seller_erase_due_hashes: [WORKER],
  // The marks of the sellers the nightly index cannot read (DSR-seller PR 2a): the worker flags and claims the alert of the day, the api settles
  fiscal_flag_unreadable_seller: [WORKER],
  fiscal_settle_unreadable_seller: [APP],
  // Gives up a refused invoice of an excluded subject (D16-B): the api only, through the door of the guard, with the evidence row in the same statement
  fiscal_abandon_purchase_document: [APP],
  fiscal_claim_seller_index_alert: [WORKER],
  fiscal_reseal_contingency: [WORKER],
  // the masked receiver of a fiscal document (Step 7.3-S11b-2): writes the three masked columns, through the door of the guard, the worker only
  fiscal_mask_document: [WORKER]
}

interface DefinerRow {
  name: string
  schema: string
  is_trigger: boolean
  config: string[] | null
  owner: string
  grantees: string[]
}

// Dropped by 20270121850000_rls_drop_store_of_resolvers: no role may ask which store owns an arbitrary id, so they must stay absent
const DROPPED_FUNCTIONS = [
  'rls_store_of_media',
  'rls_store_of_export',
  'rls_store_of_scheduled_report'
]

describe('row-level security: the SECURITY DEFINER functions of the catalog', () => {
  const raw = new pg.Client({ connectionString: connectionUrls().owner })
  let rows: DefinerRow[] = []
  let tablesOwner = ''

  beforeAll(async () => {
    await raw.connect()
    rows = (
      await raw.query<DefinerRow>(
        `SELECT p.proname AS name, n.nspname AS schema, p.prorettype = 'trigger'::regtype AS is_trigger,
                p.proconfig AS config, pg_get_userbyid(p.proowner) AS owner,
                coalesce((
                  SELECT array_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END
                         ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END)
                  FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
                ), ARRAY[]::text[]) AS grantees
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY p.proname`
      )
    ).rows
    tablesOwner = (
      await raw.query<{ owner: string }>(
        `SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.stores'::regclass`
      )
    ).rows[0]?.owner as string
  })
  afterAll(async () => {
    await raw.end().catch(() => undefined)
  })

  it('finds the definer functions at all (an empty catalog read would pass every other case)', () => {
    expect(rows.length).toBe(Object.keys(DEFINER_FUNCTIONS).length)
    expect(tablesOwner).not.toBe('')
  })

  it('lists every definer function, in the public schema, and none that no longer exists', () => {
    const found = rows.map(row => row.name)
    expect(
      rows.filter(row => row.schema !== 'public').map(row => `${row.schema}.${row.name}`)
    ).toEqual([])
    expect(found.filter(name => !(name in DEFINER_FUNCTIONS))).toEqual([])
    expect(Object.keys(DEFINER_FUNCTIONS).filter(name => !found.includes(name))).toEqual([])
    // An overload would be a second function with the same name and its own grants: it is reviewed by name, so it is refused
    expect(found.filter((name, index) => found.indexOf(name) !== index)).toEqual([])
  })

  it('gives EXECUTE to PUBLIC to none of them, and to exactly the roles of the list', () => {
    const wrong: string[] = []
    for (const row of rows) {
      const expected = DEFINER_FUNCTIONS[row.name]
      if (expected === undefined || expected === TRIGGER) continue
      expect(row.is_trigger).toBe(false)
      const want = [...expected].sort()
      if (JSON.stringify(row.grantees) !== JSON.stringify(want)) {
        wrong.push(
          `${row.name}: ${row.grantees.join(',') || '(nobody)'} instead of ${want.join(',')}`
        )
      }
    }
    expect(wrong).toEqual([])
  })

  it('keeps the trigger functions as triggers, with no EXECUTE for a role of the application', () => {
    for (const row of rows) {
      if (DEFINER_FUNCTIONS[row.name] !== TRIGGER) continue
      expect(row.is_trigger).toBe(true)
      // Only the default (PUBLIC, which cannot call a trigger function) or nobody
      expect(row.grantees.filter(grantee => grantee !== 'PUBLIC')).toEqual([])
    }
  })

  it('does not bring back the functions that told the store of any id', () => {
    expect(rows.map(row => row.name).filter(name => DROPPED_FUNCTIONS.includes(name))).toEqual([])
  })

  it('fixes the search_path of each one with pg_temp last', () => {
    const wrong: string[] = []
    for (const row of rows) {
      const entry = (row.config ?? []).find(setting => setting.startsWith('search_path='))
      const path = (entry ?? '')
        .slice('search_path='.length)
        .split(',')
        .map(part => part.trim())
      if (entry === undefined || path[path.length - 1] !== 'pg_temp') {
        wrong.push(`${row.name}: ${entry ?? 'no search_path'}`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('belongs to the owner of the tables, never to a role of the application', () => {
    expect(
      rows.filter(row => row.owner !== tablesOwner).map(row => `${row.name}: ${row.owner}`)
    ).toEqual([])
    expect([APP, WORKER]).not.toContain(tablesOwner)
  })
})
