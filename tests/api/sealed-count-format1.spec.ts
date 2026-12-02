import { join } from 'node:path'

import pg from 'pg'

import { connectionUrls } from '@platform/core/database-testing'

import {
  countFormat1,
  exitCodeOf,
  reportLines,
  runFormat1Count,
  SEALED_FORMAT1_COLUMNS,
  withReadOnlyTransaction
} from '../../scripts/lib/sealed-format1-count'
import { plantSealedRow, withoutTransactionControl } from '../helpers/plant-sealed-row'

const ROLLBACK = join(
  __dirname,
  '../../libs/core/database/rollbacks/20270328100000_sealed_refuse_format_1.rollback.sql'
)

// What an operator sees before `prisma migrate deploy` of the migration that refuses format 1: the count of every column. Run over rows that are
// planted inside a transaction that is never committed, after the rollback of the migration (with its CHECKs on, a bad value could not be planted)
describe('pnpm sealed:count-format1 (the count of values that are not format 2)', () => {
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
  // Inside a transaction of the case (the planted rows are never committed): the pieces of the count, without the transaction of its own, which
  // would end the one of the case. The READ ONLY one has its own case below, and the whole run its own in the suite of the deploy
  const countInside = async (): Promise<{ code: number; lines: string[] }> => {
    const counts = await countFormat1(client)
    return { code: exitCodeOf(counts), lines: reportLines(counts) }
  }
  const byColumn = (lines: string[]): Record<string, string> =>
    Object.fromEntries(
      lines
        .filter(line => /^[a-z_]+\.[a-z_]+=\d+$/.test(line))
        .map((line): [string, string] => [line.split('=')[0] ?? '', line.split('=')[1] ?? ''])
    )

  it('says zero for each of the 16 columns and exits 0 when none holds a value that is not format 2', async () => {
    // The whole run, with its own READ ONLY transaction, over a database whose CHECKs refuse format 1 (nothing is planted)
    const lines: string[] = []
    const code = await runFormat1Count(client, line => lines.push(line))
    expect(code).toBe(0)
    for (const { table, column } of SEALED_FORMAT1_COLUMNS) {
      expect(lines).toContain(`${table}.${column}=0`)
    }
  })

  it('counts a value of format 1 and an empty one, exactly, and exits 1', async () => {
    await inTransaction(async () => {
      await client.query(withoutTransactionControl(ROLLBACK))
      // What the shared database holds already (nothing of format 1, as its CHECKs refuse it, but a suite may leave a row): the planted ones are added to it
      const baseline = byColumn((await countInside()).lines)
      const expected = { ...baseline }
      const planted = (key: string, n: number): void => {
        expected[key] = String(Number(baseline[key]) + n)
      }
      planted('webhooks.secret', 5)
      planted('channel_connections.credentials', 1)
      planted('excluded_subject_purchases.seller_encrypted', 2)
      // Two of format 1 in one column, to tell a count from a flag
      await plantSealedRow(client, 'webhooks', 'secret', `'\\x01aabbccddeeff'::bytea`, {
        id: `'p1'`
      })
      await plantSealedRow(client, 'webhooks', 'secret', `'\\x01aabbccddeeff'::bytea`, {
        id: `'p2'`
      })
      // Any first byte that is not 2 counts, not only 1: a zero byte, a byte of a format that does not exist yet, and a value that was never sealed (text)
      const odd: Array<[string, string]> = [
        ['p3', `'\\x00aabbccddeeff'::bytea`],
        ['p4', `'\\x03aabbccddeeff'::bytea`],
        ['p5', `convert_to('a legacy value in text', 'UTF8')`]
      ]
      for (const [id, value] of odd) {
        await plantSealedRow(client, 'webhooks', 'secret', value, { id: `'${id}'` })
      }
      // An empty value in a column that is never absent
      await plantSealedRow(client, 'channel_connections', 'credentials', `''::bytea`)
      // The seller of a purchase that is not erased counts when it is not format 2; an erased one with an empty seal does not
      await plantSealedRow(
        client,
        'excluded_subject_purchases',
        'seller_encrypted',
        `'\\x01aabbccddeeff'::bytea`,
        {
          id: `'s1'`
        }
      )
      await plantSealedRow(client, 'excluded_subject_purchases', 'seller_encrypted', `''::bytea`, {
        id: `'s2'`,
        client_key: `'k2'`,
        seller_erased_at: 'now()'
      })
      // The seller of format 2 but shorter than a seal (what `fiscal_reseal_shape_ok` refuses) counts; one of the length of a seal does not
      await plantSealedRow(
        client,
        'excluded_subject_purchases',
        'seller_encrypted',
        `'\\x02aabbccdd'::bytea`,
        {
          id: `'s3'`,
          client_key: `'k3'`
        }
      )
      await plantSealedRow(
        client,
        'excluded_subject_purchases',
        'seller_encrypted',
        `('\\x02'::bytea || decode(repeat('ab', 40), 'hex'))`,
        { id: `'s4'`, client_key: `'k4'` }
      )
      // Absent where the column may be absent: not counted. Format 2: not counted
      await plantSealedRow(client, 'carrier_connections', 'credentials', 'NULL')
      await plantSealedRow(
        client,
        'plugin_installations',
        'command_secret',
        `'\\x02aabbccdd'::bytea`
      )

      const { code, lines } = await countInside()
      expect(code).toBe(1)
      expect(byColumn(lines)).toEqual(expected)
      // Never a value
      expect(lines.join('\n')).not.toMatch(/aabbcc/i)
    })
  })

  it('reads in a READ ONLY transaction: a write inside it is refused', async () => {
    await expect(
      withReadOnlyTransaction(client, async () => {
        await client.query(`CREATE TEMP TABLE must_not_exist (n int)`)
      })
    ).rejects.toMatchObject({ code: '25006' })
    // And the connection is usable again afterwards
    await client.query('SELECT 1')
  })
})
