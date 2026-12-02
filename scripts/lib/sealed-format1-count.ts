// The count behind `pnpm sealed:count-format1`: how many values of each bound sealed column are not format 2. It is what an operator reads BEFORE
// `prisma migrate deploy` of `20270328100000_sealed_refuse_format_1`: that migration refuses to run while one value is left, but `prisma migrate
// deploy` does not show why (the script has its own BEGIN, the RAISE leaves the transaction aborted and Prisma fails to save its log; the evidence is
// only in the log of Postgres). Reads only: one SELECT per column, inside a READ ONLY transaction, and it never returns a value, only a count.

export interface SealedColumn {
  readonly table: string
  readonly column: string
  // The column may be NULL: an absent value is not a value to bind. A column that cannot be NULL has no such way out
  readonly nullable: boolean
  // The seller of a purchase has a way out: the row of an erased seller keeps an empty seal on purpose
  readonly unlessErased?: string
  // A value that is format 2 but shorter than a seal can be (the seller of a purchase goes through `fiscal_reseal_shape_ok`, which also asks for
  // this length): the DO block of the migration does not count it, but the VALIDATE of its CHECK refuses it
  readonly minLength?: number
}

// What `fiscal_reseal_shape_ok` asks of a sealed value besides its format byte
const SEAL_MIN_LENGTH = 29

// The columns that the migration puts a CHECK on (and `excluded_subject_purchases.seller_encrypted`, which `fiscal_reseal_shape_ok` narrows). The spec
// of the script reads the DO block of the migration and fails when this list differs from it
export const SEALED_FORMAT1_COLUMNS: readonly SealedColumn[] = [
  { table: 'carrier_connections', column: 'credentials', nullable: true },
  { table: 'carrier_connections', column: 'webhook_secret', nullable: true },
  { table: 'channel_connections', column: 'credentials', nullable: false },
  { table: 'customer_fiscal_data', column: 'data_encrypted', nullable: false },
  { table: 'data_subject_requests', column: 'result_password_sealed', nullable: true },
  { table: 'data_subject_requests', column: 'seller_identity_proof_sealed', nullable: true },
  {
    table: 'excluded_subject_purchases',
    column: 'seller_encrypted',
    nullable: false,
    unlessErased: 'seller_erased_at',
    minLength: SEAL_MIN_LENGTH
  },
  { table: 'fiscal_contingencies', column: 'responsible_encrypted', nullable: true },
  { table: 'fiscal_documents', column: 'built_payload_encrypted', nullable: true },
  { table: 'fiscal_documents', column: 'receiver_encrypted', nullable: false },
  { table: 'fiscal_documents', column: 'void_event_encrypted', nullable: true },
  { table: 'fiscal_issuers', column: 'credentials_encrypted', nullable: true },
  { table: 'plugin_installations', column: 'command_secret', nullable: true },
  { table: 'plugin_installations', column: 'command_secret_previous', nullable: true },
  { table: 'plugin_installations', column: 'webhook_secret', nullable: true },
  { table: 'webhooks', column: 'secret', nullable: false }
]

export interface Format1Count {
  readonly table: string
  readonly column: string
  readonly count: number
}

export interface Queryable {
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>
}

// The condition is the one of the CHECK, negated: a value is format 2 only when it has a first byte and that byte is 2. An empty value is not (the
// `get_byte` of an empty bytea fails, so it is never read), and neither is an absent one in a column that cannot be absent
export function countStatement({
  table,
  column,
  nullable,
  unlessErased,
  minLength
}: SealedColumn): string {
  const format = `CASE WHEN pg_catalog.octet_length("${column}") >= 1 THEN pg_catalog.get_byte("${column}", 0) <> 2 ELSE true END`
  const notFormat2 =
    minLength === undefined
      ? format
      : `(${format} OR pg_catalog.length("${column}") < ${minLength})`
  const guards = [
    unlessErased === undefined ? undefined : `"${unlessErased}" IS NULL`,
    nullable ? `"${column}" IS NOT NULL` : undefined
  ].filter((guard): guard is string => guard !== undefined)
  return `SELECT count(*)::int AS n FROM public."${table}" WHERE ${[...guards, notFormat2].join(' AND ')}`
}

export async function countFormat1(
  db: Queryable,
  columns: readonly SealedColumn[] = SEALED_FORMAT1_COLUMNS
): Promise<Format1Count[]> {
  const counts: Format1Count[] = []
  for (const column of columns) {
    const { rows } = await db.query(countStatement(column))
    counts.push({ table: column.table, column: column.column, count: Number(rows[0]?.['n'] ?? 0) })
  }
  return counts
}

export function exitCodeOf(counts: readonly Format1Count[]): 0 | 1 {
  return counts.some(({ count }) => count > 0) ? 1 : 0
}

export function reportLines(counts: readonly Format1Count[]): string[] {
  const left = counts.filter(({ count }) => count > 0)
  return [
    ...counts.map(({ table, column, count }) => `${table}.${column}=${count}`),
    left.length === 0
      ? 'every bound column holds format 2 only: the migration can run'
      : `${left.length} column(s) still hold values that are not format 2: do not run the migration; let the sweep bind them (SEALED_BINDING_ENABLED on) and count again`
  ]
}

// Everything the count does happens inside this transaction, which is never committed: a statement that writes is refused by Postgres itself
export async function withReadOnlyTransaction<T>(
  db: Queryable,
  work: () => Promise<T>
): Promise<T> {
  await db.query('BEGIN READ ONLY')
  try {
    return await work()
  } finally {
    // A failed ROLLBACK (the connection is gone) must not hide the error of the work, which is the one to report
    await db.query('ROLLBACK').catch(() => undefined)
  }
}

export async function runFormat1Count(
  db: Queryable,
  write: (line: string) => void
): Promise<0 | 1> {
  const counts = await withReadOnlyTransaction(db, () => countFormat1(db))
  for (const line of reportLines(counts)) write(line)
  return exitCodeOf(counts)
}

// Where the count looks, without the credentials: `dotenv-flow` can take the URL from a `.env` that is not the one the operator has in mind
export function describeTarget(url: string): string {
  const parsed = new URL(url)
  return `${parsed.host}/${decodeURIComponent(parsed.pathname.slice(1))}`
}
