import { join } from 'node:path'

import pg from 'pg'

import {
  countFormat1,
  countSeeingEveryRow,
  exitCodeOf,
  reportLines,
  runFormat1Count,
  SEALED_FORMAT1_COLUMNS,
  withReadOnlyTransaction
} from '@platform/core/database/sealed-format1-count'
import { connectionUrls } from '@platform/core/database-testing'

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

  // A row that row level security hides is not counted, so a zero read by a role that is bound by it says nothing: the count must refuse to answer.
  // Row security is turned on inside the transaction of the case, never committed
  // The truth table, each row with a value of format 1 planted. Counts: superuser; BYPASSRLS; the owner (FORCE or not) with its `<table>_owner`
  // policy. Refuses: the roles of the application and of the replica; a role with SELECT and no policy; a new owner after the migrations, bound by
  // FORCE, as `<table>_owner` still names the old one
  describe('under row level security', () => {
    const PROBE = 'sealed_count_probe'
    const GROUP = 'sealed_count_probe_group'
    const tables = [...new Set(SEALED_FORMAT1_COLUMNS.map(({ table }) => table))]
    const enforced = async (work: () => Promise<void>): Promise<void> =>
      inTransaction(async () => {
        await client.query(withoutTransactionControl(ROLLBACK))
        await plantSealedRow(client, 'webhooks', 'secret', `'\\x01aabbccddeeff'::bytea`, {
          id: `'rls1'`
        })
        await client.query('SELECT rls_set_enforcement(true, $1::text[])', [tables])
        await work()
      })
    // A role that is not a superuser, does not skip row security and owns the tables, with the policy of the owner: the owner of a managed database
    const becomeOwner = async (): Promise<void> => {
      await client.query(`CREATE ROLE ${PROBE} NOLOGIN NOSUPERUSER NOBYPASSRLS`)
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${PROBE}`)
      for (const table of tables) {
        await client.query(`ALTER TABLE public.${table} OWNER TO ${PROBE}`)
        await client.query(`ALTER POLICY ${table}_owner ON public.${table} TO ${PROBE}`)
      }
    }
    const as = (role: string): Promise<unknown> => client.query(`SET LOCAL ROLE ${role}`)
    const webhooks = async (): Promise<number | undefined> =>
      (await countSeeingEveryRow(client)).find(c => c.table === 'webhooks')?.count
    const everyWebhook = async (): Promise<number> => {
      const found = (await countFormat1(client)).find(c => c.table === 'webhooks')
      if (found === undefined) throw new Error('webhooks is not counted')
      return found.count
    }

    it.each(['platform_app', 'platform_worker', 'platform_replica_ro'])(
      'refuses to answer as %s, which the policies of the tenant bind',
      async role => {
        await enforced(async () => {
          // The worker keeps BYPASSRLS until the last stage of the plan takes it away; inside this transaction only
          if (role === 'platform_worker') await client.query(`ALTER ROLE ${role} NOBYPASSRLS`)
          await as(role)
          // What it would have printed: the planted row is hidden from it
          expect(await everyWebhook()).toBe(0)
          await expect(countSeeingEveryRow(client)).rejects.toThrow(
            /does not see every row of .*webhooks.*not a zero/
          )
        })
      }
    )

    it('counts exactly as the superuser, with row security forced', async () => {
      await enforced(async () => {
        const all = await everyWebhook()
        expect(all).toBeGreaterThanOrEqual(1)
        expect(await webhooks()).toBe(all)
      })
    })

    it('counts as a role with BYPASSRLS, which no policy binds', async () => {
      await enforced(async () => {
        const all = await everyWebhook()
        await client.query('ALTER ROLE platform_worker BYPASSRLS')
        await as('platform_worker')
        expect(await webhooks()).toBe(all)
      })
    })

    it('counts as an owner that is bound by FORCE but has the policy that shows it every row', async () => {
      await enforced(async () => {
        const all = await everyWebhook()
        await becomeOwner()
        await as(PROBE)
        const active = await client.query<{ on: boolean }>(
          `SELECT row_security_active('public.webhooks'::regclass) AS on`
        )
        expect(active.rows[0]?.on).toBe(true)
        expect(await webhooks()).toBe(all)
      })
    })

    // Ownership moves and the policies keep the name of the role that ran the migrations
    const ownTheTables = async (): Promise<void> => {
      await client.query(`CREATE ROLE ${PROBE} NOLOGIN NOSUPERUSER NOBYPASSRLS`)
      await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${PROBE}`)
      for (const table of tables) {
        await client.query(`ALTER TABLE public.${table} OWNER TO ${PROBE}`)
      }
    }

    it('refuses to answer as a new owner after the migrations, while FORCE binds it', async () => {
      await enforced(async () => {
        await ownTheTables()
        await as(PROBE)
        expect(await everyWebhook()).toBe(0)
        await expect(countSeeingEveryRow(client)).rejects.toThrow(/does not see every row of /)
      })
    })

    it.each([
      ['a new owner with no policy of its own', ownTheTables],
      ['the owner with its policy', becomeOwner]
    ])(
      'counts as %s when row security is not forced: it does not bind an owner',
      async (_n, own) => {
        await enforced(async () => {
          const all = await everyWebhook()
          await own()
          for (const table of tables) {
            await client.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`)
          }
          await as(PROBE)
          expect(await webhooks()).toBe(all)
        })
      }
    )

    it.each(['FORCE', 'NO FORCE'])(
      'refuses to answer as a role that may SELECT and has no policy (%s)',
      async force => {
        await enforced(async () => {
          await client.query(`CREATE ROLE ${PROBE} NOLOGIN NOSUPERUSER NOBYPASSRLS`)
          await client.query(`GRANT USAGE ON SCHEMA public TO ${PROBE}`)
          for (const table of tables) {
            await client.query(`GRANT SELECT ON public.${table} TO ${PROBE}`)
            await client.query(`ALTER TABLE public.${table} ${force} ROW LEVEL SECURITY`)
          }
          await as(PROBE)
          expect(await everyWebhook()).toBe(0)
          await expect(countSeeingEveryRow(client)).rejects.toThrow(/does not see every row of /)
        })
      }
    )

    it.each([
      ['has no policy of its own', [`DROP POLICY webhooks_owner ON public.webhooks`]],
      [
        'has a policy that only shows rows to an update',
        [
          `DROP POLICY webhooks_owner ON public.webhooks`,
          `CREATE POLICY probe_update ON public.webhooks FOR UPDATE TO ${PROBE} USING (true)`
        ]
      ],
      [
        'has a policy with a condition',
        [`ALTER POLICY webhooks_owner ON public.webhooks USING (store_id = 'none')`]
      ],
      [
        'is narrowed by a restrictive policy',
        [
          `CREATE POLICY probe_narrow ON public.webhooks AS RESTRICTIVE FOR SELECT TO PUBLIC USING (store_id = 'none')`
        ]
      ],
      [
        'is narrowed by a restrictive policy for every command',
        [
          `CREATE POLICY probe_narrow ON public.webhooks AS RESTRICTIVE FOR ALL TO PUBLIC USING (store_id = 'none')`
        ]
      ],
      [
        'is a member of the role of the policy through a grant WITH INHERIT FALSE',
        [
          `CREATE ROLE ${GROUP} NOLOGIN`,
          `GRANT ${GROUP} TO ${PROBE} WITH INHERIT FALSE`,
          `ALTER POLICY webhooks_owner ON public.webhooks TO ${GROUP}`
        ]
      ],
      [
        'has the policy of another role only',
        [`ALTER POLICY webhooks_owner ON public.webhooks TO platform_app`]
      ],
      // A member that does not inherit is not covered by the policy of its group: `MEMBER` would call it covered, `USAGE` does not
      [
        'is a member without INHERIT of the role the policy is for',
        [
          `ALTER ROLE ${PROBE} NOINHERIT`,
          `CREATE ROLE ${GROUP} NOLOGIN`,
          `GRANT ${GROUP} TO ${PROBE}`,
          `ALTER POLICY webhooks_owner ON public.webhooks TO ${GROUP}`
        ]
      ]
    ])('refuses to answer as an owner that %s', async (_name, statements) => {
      await enforced(async () => {
        await becomeOwner()
        for (const statement of statements) await client.query(statement)
        await as(PROBE)
        // The planted row is hidden from it in each of these
        expect(await everyWebhook()).toBe(0)
        await expect(countSeeingEveryRow(client)).rejects.toThrow(
          /does not see every row of webhooks \(/
        )
      })
    })

    // No table of the count is taken on trust: each one alone, without what shows its owner every row, stops the count and is named
    it.each(tables)(
      'checks %s: without its owner policy the count refuses and names it',
      async table => {
        await enforced(async () => {
          await becomeOwner()
          await client.query(`DROP POLICY ${table}_owner ON public.${table}`)
          await as(PROBE)
          await expect(countSeeingEveryRow(client)).rejects.toThrow(
            new RegExp(`does not see every row of ${table} \\(`)
          )
        })
      }
    )

    // A restrictive policy narrows only the roles it is for: one of another role takes nothing from this one
    it('counts when a restrictive policy is for another role only', async () => {
      await enforced(async () => {
        const all = await everyWebhook()
        await becomeOwner()
        await client.query(
          `CREATE POLICY probe_narrow ON public.webhooks AS RESTRICTIVE FOR ALL TO platform_app USING (false)`
        )
        await as(PROBE)
        expect(await everyWebhook()).toBe(all)
        expect(await webhooks()).toBe(all)
      })
    })

    it.each([
      ['PUBLIC', [`ALTER POLICY webhooks_owner ON public.webhooks TO PUBLIC`]],
      [
        'a role it is a member of',
        [
          `CREATE ROLE ${GROUP} NOLOGIN`,
          `GRANT ${GROUP} TO ${PROBE}`,
          `ALTER POLICY webhooks_owner ON public.webhooks TO ${GROUP}`
        ]
      ]
    ])('counts when the policy that shows every row is for %s', async (_name, statements) => {
      await enforced(async () => {
        const all = await everyWebhook()
        await becomeOwner()
        for (const statement of statements) await client.query(statement)
        await as(PROBE)
        expect(await webhooks()).toBe(all)
      })
    })

    it('counts as a role of the application while row security is off: nothing hides a row from it', async () => {
      await inTransaction(async () => {
        await client.query('SELECT rls_set_enforcement(false, $1::text[])', [tables])
        const all = await everyWebhook()
        await as('platform_app')
        expect(await webhooks()).toBe(all)
      })
    })

    // The locks of the count hold policies and owners still, but not a role: `ALTER ROLE ... BYPASSRLS` or a `GRANT` of the owner can arrive in the
    // middle, so the role must see every row both before the count and after it
    it.each(['before', 'after'])(
      'refuses when the role does not see every row %s the count only',
      async when => {
        let counted = false
        const db = {
          query: (sql: string) => {
            if (!sql.includes('row_security_active')) {
              counted = true
              return Promise.resolve({ rows: [{ n: 0 }] })
            }
            const hidden = counted === (when === 'after')
            return Promise.resolve({ rows: hidden ? [{ name: 'webhooks' }] : [] })
          }
        }
        await expect(countSeeingEveryRow(db)).rejects.toThrow(/does not see every row of webhooks/)
      }
    )

    it('prints no count and no verdict when it refuses', async () => {
      await enforced(async () => {
        await as('platform_app')
        // The transaction of its own is the one of the case here: BEGIN and ROLLBACK are left out
        const inside = {
          query: (sql: string) =>
            /^(BEGIN|ROLLBACK)/.test(sql) ? Promise.resolve({ rows: [] }) : client.query(sql)
        }
        const lines: string[] = []
        await expect(runFormat1Count(inside, line => lines.push(line))).rejects.toThrow(
          /not a zero/
        )
        expect(lines).toEqual([])
      })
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
