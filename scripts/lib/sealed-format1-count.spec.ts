import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  countStatement,
  describeTarget,
  exitCodeOf,
  reportLines,
  SEALED_FORMAT1_COLUMNS
} from '@platform/core/database/sealed-format1-count'

const MIGRATION = join(
  __dirname,
  '../../libs/core/database/prisma/migrations/20270328100000_sealed_refuse_format_1/migration.sql'
)

// The columns the DO block of the migration counts, read from the migration itself: the list of the script cannot drift from it
function columnsOfTheMigration(): string[] {
  const sql = readFileSync(MIGRATION, 'utf8')
  return [...sql.matchAll(/evidence \|\| '([a-z_]+\.[a-z_]+)='/g)].map(match => match[1] ?? '')
}

describe('The count of values that are not format 2', () => {
  it('covers the 16 columns that the migration counts, no more and no less', () => {
    const own = SEALED_FORMAT1_COLUMNS.map(({ table, column }) => `${table}.${column}`)
    expect(own).toHaveLength(16)
    expect([...own].sort()).toEqual([...columnsOfTheMigration()].sort())
  })

  it('counts a value as the CHECK refuses it: an empty one is not format 2, and the first byte is read only when there is one', () => {
    for (const column of SEALED_FORMAT1_COLUMNS) {
      const sql = countStatement(column)
      expect(sql).toContain(`octet_length("${column.column}") >= 1`)
      expect(sql).toContain(`get_byte("${column.column}", 0) <> 2`)
      expect(sql).toContain('ELSE true END')
    }
  })

  it('counts the seller of a purchase only while it is not erased', () => {
    const seller = SEALED_FORMAT1_COLUMNS.find(c => c.column === 'seller_encrypted')
    if (seller === undefined) throw new Error('the seller of a purchase is not in the list')
    expect(countStatement(seller)).toContain('"seller_erased_at" IS NULL')
  })

  it('writes nothing: every statement is one SELECT', () => {
    for (const column of SEALED_FORMAT1_COLUMNS) {
      const sql = countStatement(column)
      expect(sql).toMatch(/^SELECT count\(\*\)::int AS n FROM public\./)
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i)
    }
  })

  it('prints table.column=count for every column, and a value of none', () => {
    const counts = SEALED_FORMAT1_COLUMNS.map(({ table, column }, i) => ({
      table,
      column,
      count: i === 0 ? 3 : 0
    }))
    const lines = reportLines(counts)
    expect(lines.filter(line => /^[a-z_]+\.[a-z_]+=\d+$/.test(line))).toHaveLength(16)
    expect(lines).toContain(`${counts[0]?.table}.${counts[0]?.column}=3`)
  })

  it('exits 1 when any count is above zero and 0 when all are zero', () => {
    const zero = SEALED_FORMAT1_COLUMNS.map(({ table, column }) => ({ table, column, count: 0 }))
    expect(exitCodeOf(zero)).toBe(0)
    expect(exitCodeOf(zero.map((c, i) => (i === 15 ? { ...c, count: 1 } : c)))).toBe(1)
  })

  it('guards a column that may be absent, a column that may not and the seller of a purchase, each in its own way', () => {
    const of = (column: string): string => {
      const found = SEALED_FORMAT1_COLUMNS.find(c => c.column === column)
      if (found === undefined) throw new Error(`${column} is not in the list`)
      return countStatement(found)
    }
    const test = `CASE WHEN pg_catalog.octet_length("secret") >= 1 THEN pg_catalog.get_byte("secret", 0) <> 2 ELSE true END`
    // Not nullable: no guard, an absent value is counted by the ELSE branch
    expect(of('secret')).toBe(`SELECT count(*)::int AS n FROM public."webhooks" WHERE ${test}`)
    // Nullable: an absent value is not a value to bind
    expect(of('command_secret')).toBe(
      `SELECT count(*)::int AS n FROM public."plugin_installations" WHERE "command_secret" IS NOT NULL AND ${test.replaceAll('"secret"', '"command_secret"')}`
    )
    // The seller: only while it is not erased
    expect(of('seller_encrypted')).toBe(
      `SELECT count(*)::int AS n FROM public."excluded_subject_purchases" WHERE "seller_erased_at" IS NULL AND (${test.replaceAll('"secret"', '"seller_encrypted"')} OR pg_catalog.length("seller_encrypted") < 29)`
    )
  })

  it('names the host and the database it looks at and never the credentials', () => {
    const named = describeTarget(
      'postgresql://owner:s3cret%21@db.example.com:6543/platform_prod?sslmode=require'
    )
    expect(named).toBe('db.example.com:6543/platform_prod')
    expect(named).not.toMatch(/owner|s3cret/)
  })
})
