import { readFileSync } from 'node:fs'

import type pg from 'pg'

// The script has its own BEGIN and COMMIT: the case wraps it in the transaction it throws away
export function withoutTransactionControl(file: string): string {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => !/^\s*(BEGIN|COMMIT);\s*$/i.test(line))
    .join('\n')
}

// One row of the table with only the value under test planted in format 1: the migration, back to its state before (the rollback), must refuse
// to run and say which column holds it. Inside a transaction that is never committed, with the foreign keys and the other CHECKs of the table
// off for it (the row is not a real one: every other column takes the value of its default or a plain one for its type)
export async function plantSealedRow(
  client: pg.Client,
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
