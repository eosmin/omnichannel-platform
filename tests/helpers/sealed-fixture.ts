// A value shaped as a sealed one of format 2 (the byte the columns that are bound to their rows demand, Step 7.3-S18 PR 4) that no key opens: the
// fixture of a row that has to exist but whose secret nobody reads, or one that must come out unreadable. What a test needs to READ is sealed
// with the cipher and the associated data of its row instead (`channelCredentialsAad`, `sealedAad`, ...).
const FORMAT_BOUND = 2

export function unopenableSealed(label = 'fixture'): Buffer<ArrayBuffer> {
  return Buffer.concat([Buffer.from([FORMAT_BOUND]), Buffer.from(label)])
}

// The CHECK that the migration of PR 4 puts on a bound column, as it writes it (the name and the expression must stay the same text)
function boundCheck(
  table: string,
  column: string,
  nullable: boolean
): { name: string; sql: string } {
  const name = `chk_${table}_${column}_bound`
  const shape = `CASE WHEN pg_catalog.octet_length(${column}) >= 1 THEN pg_catalog.get_byte(${column}, 0) = 2 ELSE false END`
  const expression = nullable ? `${column} IS NULL OR (${shape})` : shape
  return {
    name,
    sql: `ALTER TABLE public."${table}" ADD CONSTRAINT "${name}" CHECK (${expression}) NOT VALID`
  }
}

// The minimum of the owner client these helpers need
interface RawOwner {
  $executeRawUnsafe(query: string): Promise<number>
}

// Runs `work` with the CHECK of a bound column off, so the case can plant a value written BEFORE the binding (format 1), which the column no longer
// takes. `work` does its sweep and checks the result; afterwards the CHECK is put back NOT VALID and VALIDATED: a value that is still in format 1
// makes the VALIDATE fail, and so the case (the proof that the sweep brought the column to format 2). The check is put back even when `work` throws,
// and the rows of the case must be gone (or fixed) by then, or the next suite would find the column without its guard.
export async function withoutBoundCheck(
  owner: RawOwner,
  column: { table: string; column: string; nullable: boolean },
  work: () => Promise<void>
): Promise<void> {
  const { name, sql } = boundCheck(column.table, column.column, column.nullable)
  await owner.$executeRawUnsafe(
    `ALTER TABLE public."${column.table}" DROP CONSTRAINT IF EXISTS "${name}"`
  )
  let failure: unknown
  try {
    await work()
  } catch (error) {
    failure = error
  }
  // Back on, whatever happened above
  await owner.$executeRawUnsafe(
    `ALTER TABLE public."${column.table}" DROP CONSTRAINT IF EXISTS "${name}"`
  )
  await owner.$executeRawUnsafe(sql)
  if (failure !== undefined) {
    throw failure instanceof Error ? failure : new Error('the case failed', { cause: failure })
  }
  await owner.$executeRawUnsafe(
    `ALTER TABLE public."${column.table}" VALIDATE CONSTRAINT "${name}"`
  )
}

// Validates the CHECK of a bound column again, for a case that left it NOT VALID on purpose (a value of format 1 stayed in the column while it ran) and
// has put the row right since: the suites that follow find the column as the migration left it
export async function revalidateBoundCheck(
  owner: RawOwner,
  column: { table: string; column: string }
): Promise<void> {
  await owner.$executeRawUnsafe(
    `ALTER TABLE public."${column.table}" VALIDATE CONSTRAINT "chk_${column.table}_${column.column}_bound"`
  )
}
