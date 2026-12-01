import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import pg from 'pg'

import { connectionUrls } from '@platform/core/database-testing'

const MIGRATION = join(
  __dirname,
  '../../libs/core/database/prisma/migrations/20270328100000_sealed_refuse_format_1/migration.sql'
)
const ROLLBACK = join(
  __dirname,
  '../../libs/core/database/rollbacks/20270328100000_sealed_refuse_format_1.rollback.sql'
)

// The columns that the migration puts a CHECK on: [table, column, nullable]. The list is written here again on purpose: a column dropped from the
// migration by mistake fails this spec.
const COLUMNS = [
  ['carrier_connections', 'credentials', true],
  ['carrier_connections', 'webhook_secret', true],
  ['channel_connections', 'credentials', false],
  ['customer_fiscal_data', 'data_encrypted', false],
  ['data_subject_requests', 'result_password_sealed', true],
  ['data_subject_requests', 'seller_identity_proof_sealed', true],
  ['fiscal_contingencies', 'responsible_encrypted', true],
  ['fiscal_documents', 'built_payload_encrypted', true],
  ['fiscal_documents', 'receiver_encrypted', false],
  ['fiscal_documents', 'void_event_encrypted', true],
  ['fiscal_issuers', 'credentials_encrypted', true],
  ['plugin_installations', 'command_secret', true],
  ['plugin_installations', 'command_secret_previous', true],
  ['plugin_installations', 'webhook_secret', true],
  ['webhooks', 'secret', false]
] as const

// The script has its own BEGIN and COMMIT: the case wraps it in the transaction it throws away
function body(file: string): string {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => !/^\s*(BEGIN|COMMIT);\s*$/i.test(line))
    .join('\n')
}

// Step 7.3-S18, PR 4: the bound columns refuse a value sealed without its data. Run as the owner, inside transactions that are never committed (the
// statements take their locks until the end of each case, so the suites of this folder run one at a time, `--runInBand`).
describe('The migration that makes the bound columns refuse format 1', () => {
  let client: pg.Client

  beforeAll(async () => {
    client = new pg.Client({ connectionString: connectionUrls().owner })
    await client.connect()
  })
  afterAll(async () => {
    await client.end()
  })

  const inTransaction = async (work: () => Promise<void>): Promise<void> => {
    await client.query('BEGIN')
    try {
      await work()
    } finally {
      await client.query('ROLLBACK')
    }
  }
  const constraintOf = (table: string, column: string): string => `chk_${table}_${column}_bound`

  it.each(COLUMNS)('has a validated CHECK on %s.%s', async (table, column) => {
    const rows = await client.query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
      [`public.${table}`, constraintOf(table, column)]
    )
    expect(rows.rows).toEqual([{ convalidated: true }])
  })

  // The expression of each CHECK, taken from the database and run over bytes on a table of its own: a CHECK that accepts format 1, an empty value or
  // a value that is not a sealed one fails here, whatever the table that holds it needs to be filled in
  it.each(COLUMNS)(
    'the CHECK of %s.%s takes format 2 and refuses format 1, an empty and an odd value',
    async (table, column, nullable) => {
      const definition = await client.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
        [`public.${table}`, constraintOf(table, column)]
      )
      const check = (definition.rows[0]?.def ?? '').replace(new RegExp(`\\b${column}\\b`, 'g'), 'v')
      expect(check).toMatch(/^CHECK/)
      await inTransaction(async () => {
        await client.query(
          `CREATE TEMP TABLE probe (n int, v bytea, CONSTRAINT probe_check ${check}) ON COMMIT DROP`
        )
        const insert = (hex: string | null): Promise<unknown> =>
          client.query(
            `INSERT INTO probe VALUES (1, ${hex === null ? 'NULL' : `'\\x${hex}'::bytea`})`
          )
        await insert('02')
        await insert('02aabbccdd')
        for (const refused of ['01', '01aabbccddeeff', '', '00', '03aa', '6e6f74']) {
          await client.query('SAVEPOINT s')
          await expect(insert(refused)).rejects.toMatchObject({ code: '23514' })
          await client.query('ROLLBACK TO SAVEPOINT s')
        }
        if (nullable) await insert(null)
        else {
          await client.query('SAVEPOINT s')
          await expect(insert(null)).rejects.toBeDefined()
          await client.query('ROLLBACK TO SAVEPOINT s')
        }
      })
    }
  )

  it('keeps the CHECK of the seller of a purchase validated, with the way out of an erased seller, over the narrowed shape', async () => {
    const found = await client.query<{ def: string; convalidated: boolean }>(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
       WHERE conrelid = to_regclass('public.excluded_subject_purchases') AND conname = 'chk_excluded_subject_purchases_seller'`
    )
    expect(found.rows[0]?.convalidated).toBe(true)
    expect(found.rows[0]?.def).toMatch(
      /seller_erased_at IS NOT NULL.*fiscal_reseal_shape_ok\(seller_encrypted\)/
    )
    await inTransaction(async () => {
      await client.query(
        `CREATE TEMP TABLE seller_probe (v bytea, erased timestamp, CONSTRAINT c CHECK (erased IS NOT NULL OR fiscal_reseal_shape_ok(v))) ON COMMIT DROP`
      )
      const insert = (hex: string, erased: boolean): Promise<unknown> =>
        client.query(
          `INSERT INTO seller_probe VALUES ('\\x${hex}'::bytea, ${erased ? 'now()' : 'NULL'})`
        )
      await insert('', true)
      await insert(`02${'ab'.repeat(40)}`, false)
      for (const hex of [`01${'ab'.repeat(40)}`, '', '02aa']) {
        await client.query('SAVEPOINT s')
        await expect(insert(hex, false)).rejects.toMatchObject({ code: '23514' })
        await client.query('ROLLBACK TO SAVEPOINT s')
      }
    })
  })

  it('narrows fiscal_reseal_shape_ok to format 2', async () => {
    const ok = async (version: number, length = 40): Promise<boolean> =>
      (
        await client.query<{ ok: boolean }>(
          `SELECT fiscal_reseal_shape_ok(set_byte(decode(repeat('00', $1), 'hex'), 0, $2)) AS ok`,
          [length, version]
        )
      ).rows[0]?.ok === true
    expect(await ok(2)).toBe(true)
    expect(await ok(1)).toBe(false)
    expect(await ok(3)).toBe(false)
    // Still a value as long as a seal: a short one is not
    expect(await ok(2, 10)).toBe(false)
  })

  it('refuses to run while a value is not format 2, names the table, the column and the count and no value, and writes nothing', async () => {
    await inTransaction(async () => {
      // Back to the state before the migration, then one value of format 1 is planted by hand (the sweep did not run)
      await client.query(body(ROLLBACK))
      // A row of the webhooks with the foreign keys off for this transaction (the store does not have to exist: nothing is committed)
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(
        `INSERT INTO webhooks (id, store_id, url, events, secret, created_by, updated_at)
         VALUES ('mig-planted', 'mig-store', 'https://hooks.example.com/m', ARRAY['order.created'], '\\x01aabbccddeeff'::bytea, 'u', now())`
      )
      await client.query('SAVEPOINT s')
      const failure = await client.query(body(MIGRATION)).then(
        () => undefined,
        (error: unknown) => error as { message: string; code?: string }
      )
      await client.query('ROLLBACK TO SAVEPOINT s')
      expect(failure?.code).toBe('23514')
      // The evidence names the column and the count: the sweep tells the person where to look. It never carries a byte of a value
      expect(failure?.message).toMatch(/webhooks\.secret=\d+/)
      expect(failure?.message).not.toMatch(/aabbccdd/i)
    })
  })

  // One row of the table with only the value under test planted in format 1: the migration, back to its state before (the rollback), must refuse
  // to run and say which column holds it. Inside a transaction that is never committed, with the foreign keys and the other CHECKs of the table
  // off for it (the row is not a real one: every other column takes the value of its default or a plain one for its type)
  async function plant(
    table: string,
    column: string,
    value = `'\\\\x01aabbccddeeff'::bytea`,
    others: Record<string, string> = {}
  ): Promise<void> {
    await client.query('SET LOCAL session_replication_role = replica')
    const checks = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'c'`,
      [`public.${table}`]
    )
    for (const { conname } of checks.rows) {
      await client.query(`ALTER TABLE public."${table}" DROP CONSTRAINT "${conname}"`)
    }
    const columns = await client.query<{
      column_name: string
      data_type: string
      udt_name: string
    }>(
      `SELECT column_name, data_type, udt_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
      [table]
    )
    const literal = (type: string, udt: string): string => {
      if (/int|numeric|double|real/.test(type)) return '0'
      if (type === 'boolean') return 'false'
      if (/timestamp/.test(type)) return 'now()'
      if (type === 'date') return 'current_date'
      if (type === 'json' || type === 'jsonb') return `'{}'`
      if (type === 'ARRAY') return `'{}'`
      if (type === 'bytea') return `'\\x02'::bytea`
      if (type === 'uuid') return 'gen_random_uuid()'
      if (type === 'USER-DEFINED') throw new Error(`no plain value for the type ${udt}`)
      return `'x'`
    }
    const names: string[] = []
    const values: string[] = []
    for (const c of columns.rows) {
      if (c.column_name === column || c.column_name in others) continue
      names.push(`"${c.column_name}"`)
      values.push(literal(c.data_type, c.udt_name))
    }
    names.push(`"${column}"`)
    values.push(value)
    for (const [name, literal] of Object.entries(others)) {
      names.push(`"${name}"`)
      values.push(literal)
    }
    await client.query(
      `INSERT INTO public."${table}" (${names.join(', ')}) VALUES (${values.join(', ')})`
    )
  }

  it.each(COLUMNS)(
    'refuses to run for a format 1 value in %s.%s, and names that column',
    async (table, column) => {
      await inTransaction(async () => {
        await client.query(body(ROLLBACK))
        await plant(table, column)
        await client.query('SAVEPOINT s')
        const failure = await client.query(body(MIGRATION)).then(
          () => undefined,
          (error: unknown) => error as { message: string; code?: string }
        )
        await client.query('ROLLBACK TO SAVEPOINT s')
        expect(failure?.code).toBe('23514')
        expect(failure?.message).toContain(`${table}.${column}=1`)
        expect(failure?.message).not.toMatch(/aabbccdd/i)
      })
    }
  )

  it('refuses to run for a format 1 seller of a purchase from an excluded subject, and names that column', async () => {
    await inTransaction(async () => {
      await client.query(body(ROLLBACK))
      await plant('excluded_subject_purchases', 'seller_encrypted')
      await client.query('SAVEPOINT s')
      const failure = await client.query(body(MIGRATION)).then(
        () => undefined,
        (error: unknown) => error as { message: string; code?: string }
      )
      await client.query('ROLLBACK TO SAVEPOINT s')
      expect(failure?.code).toBe('23514')
      expect(failure?.message).toContain('excluded_subject_purchases.seller_encrypted=1')
    })
  })

  it('does not stop for an erased seller: an empty seal with the date of the erasure is what an erasure leaves', async () => {
    await inTransaction(async () => {
      await client.query(body(ROLLBACK))
      await plant('excluded_subject_purchases', 'seller_encrypted', `''::bytea`, {
        seller_erased_at: 'now()'
      })
      // `plant` took every CHECK of the table off to write its row; the one of the seller is put back as the database had it before the migration
      await client.query(
        `ALTER TABLE public.excluded_subject_purchases ADD CONSTRAINT chk_excluded_subject_purchases_seller
         CHECK (seller_erased_at IS NOT NULL OR fiscal_reseal_shape_ok(seller_encrypted))`
      )
      await client.query(body(MIGRATION))
      const kept = await client.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'chk_excluded_subject_purchases_seller' AND convalidated`
      )
      expect(kept.rowCount).toBe(1)
    })
  })

  it('runs again on a database where it already ran, and its rollback runs twice and touches no row', async () => {
    await inTransaction(async () => {
      const before = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM webhooks`))
        .rows[0]
      await client.query(body(ROLLBACK))
      await client.query(body(ROLLBACK))
      for (const [table, column] of COLUMNS) {
        const left = await client.query(
          `SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
          [`public.${table}`, constraintOf(table, column)]
        )
        expect(left.rowCount).toBe(0)
      }
      // The rollback gives the old rule back: format 1 is a shape again
      const shaped = await client.query<{ ok: boolean }>(
        `SELECT fiscal_reseal_shape_ok(set_byte(decode(repeat('00', 40), 'hex'), 0, 1)) AS ok`
      )
      expect(shaped.rows[0]?.ok).toBe(true)
      expect(
        (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM webhooks`)).rows[0]
      ).toEqual(before)
      // And the migration puts it all back
      await client.query(body(MIGRATION))
      const validated = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_constraint WHERE conname LIKE 'chk\\_%\\_bound' AND convalidated`
      )
      expect(validated.rows[0]?.n).toBeGreaterThanOrEqual(COLUMNS.length)
    })
  })
})
