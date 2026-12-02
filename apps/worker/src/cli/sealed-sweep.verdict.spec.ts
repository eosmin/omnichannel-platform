import {
  DATABASE_IDENTITY_SQL,
  sealedSweepPreflight,
  sealedSweepVerdict,
  type VerdictClient
} from './sealed-sweep.verdict'

const URL_OF_OWNER = 'postgresql://owner:secret-password@db.example.test:5432/platform'
const SAME = { database: '16384', started: '1.5' }

interface Fake {
  client: VerdictClient
  statements: string[]
  ended: boolean
}

function fake(
  over: { hidden?: string[]; left?: number; identity?: object; fail?: Error } = {}
): Fake {
  const state: Fake = { statements: [], ended: false, client: undefined as never }
  state.client = {
    connect: () => (over.fail === undefined ? Promise.resolve() : Promise.reject(over.fail)),
    end: () => {
      state.ended = true
      return Promise.resolve()
    },
    query: (sql: string) => {
      state.statements.push(sql)
      if (sql === DATABASE_IDENTITY_SQL)
        return Promise.resolve({ rows: [{ ...(over.identity ?? SAME) }] })
      if (sql.includes('row_security_active'))
        return Promise.resolve({ rows: (over.hidden ?? []).map(name => ({ name })) })
      if (sql.startsWith('SELECT count'))
        return Promise.resolve({ rows: [{ n: sql.includes('"webhooks"') ? (over.left ?? 0) : 0 }] })
      return Promise.resolve({ rows: [] })
    }
  }
  return state
}

async function verdict(
  database: Fake,
  ownerUrl: string | undefined = URL_OF_OWNER
): Promise<{ exit: number; said: string }> {
  const lines: string[] = []
  const exit = await sealedSweepVerdict({
    ownerUrl,
    identityOfTheSweep: () => Promise.resolve(SAME),
    open: () => database.client,
    write: line => lines.push(line)
  })
  return { exit, said: lines.join('\n') }
}

describe('The verdict of the sealed sweep', () => {
  it('is 0 when nothing is left, read in a read only transaction, and names the database without its password', async () => {
    const database = fake()

    const { exit, said } = await verdict(database)

    expect(exit).toBe(0)
    expect(said).toContain('db.example.test:5432/platform')
    expect(said).toContain('webhooks.secret=0')
    expect(said).not.toContain('secret-password')
    expect(database.statements).toContain('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY')
    expect(database.ended).toBe(true)
  })

  it('is 1 when a value is left', async () => {
    expect((await verdict(fake({ left: 2 }))).exit).toBe(1)
  })

  it.each([
    [true, SAME],
    [false, { database: '999', started: '1.5' }]
  ])('answers %s before any write, from the identity alone', async (expected, identity) => {
    const database = fake({ identity })

    const same = await sealedSweepPreflight({
      ownerUrl: URL_OF_OWNER,
      identityOfTheSweep: () => Promise.resolve(SAME),
      open: () => database.client,
      write: () => undefined
    })

    expect(same).toBe(expected)
    expect(database.statements[0]).toBe(DATABASE_IDENTITY_SQL)
    expect(database.statements.filter(sql => sql.startsWith('SELECT count'))).toEqual([])
    expect(database.ended).toBe(true)
  })

  it('says before any write that the role does not see every row', async () => {
    const lines: string[] = []

    const may = await sealedSweepPreflight({
      ownerUrl: URL_OF_OWNER,
      identityOfTheSweep: () => Promise.resolve(SAME),
      open: () => fake({ hidden: ['webhooks'] }).client,
      write: line => lines.push(line)
    })

    expect(may).toBe(false)
    expect(lines.join('\n')).toContain('does not see every row of webhooks')
  })

  it('is 2 when the swept database cannot be identified', async () => {
    const lines: string[] = []

    const exit = await sealedSweepVerdict({
      ownerUrl: URL_OF_OWNER,
      identityOfTheSweep: () => Promise.resolve(undefined),
      open: () => fake().client,
      write: line => lines.push(line)
    })

    expect(exit).toBe(2)
    expect(lines.join('\n')).toContain('is not the database')
  })

  it('is 2 without the URL of the owner', async () => {
    const lines: string[] = []
    const exit = await sealedSweepVerdict({
      ownerUrl: undefined,
      identityOfTheSweep: () => Promise.resolve(SAME),
      open: () => fake().client,
      write: line => lines.push(line)
    })

    expect(exit).toBe(2)
    expect(lines.join('\n')).toContain('DIRECT_DATABASE_URL')
  })

  it.each([
    ['another database', { database: '999', started: '1.5' }],
    ['another server', { database: '16384', started: '2.5' }]
  ])(
    'is 2, with no count, when the owner URL is %s than the one swept',
    async (_case, identity) => {
      const database = fake({ identity })

      const { exit, said } = await verdict(database)

      expect(exit).toBe(2)
      expect(said).not.toContain('=0')
      expect(database.ended).toBe(true)
    }
  )

  it('is 2, with no count, when the role does not see every row, and says why', async () => {
    const { exit, said } = await verdict(fake({ hidden: ['webhooks'] }))

    expect(exit).toBe(2)
    expect(said).toContain('does not see every row of webhooks')
    expect(said).not.toContain('=0')
  })

  it('is 2 for any other failure, naming it without its message', async () => {
    const { exit, said } = await verdict(fake({ fail: new TypeError('secret-password in a URL') }))

    expect(exit).toBe(2)
    expect(said).toContain('TypeError')
    expect(said).not.toContain('secret-password')
  })
})
