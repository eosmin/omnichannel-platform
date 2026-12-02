import type { SweepArgs } from './sealed-sweep.args'
import { runSealedSweep, type SweepPass, type SweepPorts } from './sealed-sweep.runner'

const pass = (over: Partial<SweepPass> = {}): SweepPass => ({
  scanned: 1,
  current: 0,
  resealed: 0,
  masked: 0,
  maskFailed: {},
  conflicts: 0,
  failed: {},
  truncated: false,
  ...over
})

const APPLY: SweepArgs = { organizations: 'all', apply: true, rotate: false }

interface Fake extends SweepPorts {
  lines: string[]
  calls: string[]
}

function ports(over: Partial<SweepPorts> = {}): Fake {
  const lines: string[] = []
  const calls: string[] = []
  return {
    lines,
    calls,
    switchOn: true,
    previousKey: false,
    deployedKey: () => Promise.resolve('none'),
    sameDatabase: () => Promise.resolve(true),
    auditLost: () => 0,
    organizationPages: () => [['org-a'], ['org-b']],
    organizationCount: () => Promise.resolve(2),
    organizationExists: () => Promise.resolve(true),
    credentials: (organizationId, rotate) => {
      calls.push(`credentials:${organizationId}:${String(rotate)}`)
      return Promise.resolve(pass())
    },
    fiscal: organizationId => {
      calls.push(`fiscal:${organizationId}`)
      return Promise.resolve(pass())
    },
    verdict: () => {
      calls.push('verdict')
      return Promise.resolve(0)
    },
    write: line => lines.push(line),
    ...over
  }
}

describe('The run of the sealed sweep', () => {
  it('sweeps the credentials and the fiscal values of every organization of every page, then asks for the verdict', async () => {
    const p = ports()

    expect(await runSealedSweep(APPLY, p)).toBe(0)

    expect(p.calls).toEqual([
      'credentials:org-a:false',
      'fiscal:org-a',
      'credentials:org-b:false',
      'fiscal:org-b',
      'verdict'
    ])
  })

  it('writes nothing when the database to count is not the one it would sweep', async () => {
    const p = ports({ sameDatabase: () => Promise.resolve(false) })

    expect(await runSealedSweep(APPLY, p)).toBe(2)

    expect(p.calls).toEqual([])
    expect(p.lines.join('\n')).toContain('Nothing was written')
  })

  it('refuses an unknown organization in a dry run too, and says the counts are of the whole database', async () => {
    const p = ports({ organizationExists: () => Promise.resolve(false) })

    expect(await runSealedSweep({ organizations: ['x'], apply: false, rotate: false }, p)).toBe(2)
    expect(p.calls).toEqual([])

    const known = ports()
    await runSealedSweep({ organizations: ['x'], apply: false, rotate: false }, known)
    expect(known.lines.join('\n')).toContain('whole database')
  })

  it('answers 1 when a receiver could not be opened for its mask, and names the code', async () => {
    const p = ports({
      fiscal: () => Promise.resolve(pass({ maskFailed: { key_mismatch: 1 } }))
    })

    expect(await runSealedSweep(APPLY, p)).toBe(1)

    expect(p.lines.join('\n')).toContain('maskFailed={"key_mismatch":1}')
  })

  it('answers 1 when an audit entry was lost, and says how many', async () => {
    const p = ports({ auditLost: () => 2 })

    expect(await runSealedSweep(APPLY, p)).toBe(1)

    expect(p.lines.join('\n')).toContain('2 audit entries could not be written')
  })

  it('says how many were current already and, by column, what is still without its binding', async () => {
    const p = ports({
      credentials: () =>
        Promise.resolve(pass({ current: 3, pendingBinding: { 'webhooks.secret': 1 } }))
    })

    await runSealedSweep(APPLY, p)

    expect(p.lines.join('\n')).toContain('current=3')
    expect(p.lines.join('\n')).toContain('pendingBinding={"webhooks.secret":1}')
  })

  it('answers 1 when the table holds more organizations than the run swept, and says so', async () => {
    const p = ports({ organizationCount: () => Promise.resolve(3) })

    expect(await runSealedSweep(APPLY, p)).toBe(1)

    expect(p.lines.join('\n')).toContain('2 of 3 organizations were swept')
  })

  it('does not count the organization that stopped part way as swept', async () => {
    const p = ports({
      fiscal: id =>
        id === 'org-a' ? Promise.reject(new Error('stopped')) : Promise.resolve(pass())
    })

    expect(
      await runSealedSweep(
        { ...APPLY, rotate: true },
        { ...p, previousKey: true, deployedKey: () => Promise.resolve('current') }
      )
    ).toBe(2)

    expect(p.lines.join('\n')).toContain('1 of 2 organizations were swept')
  })

  it('still says what was lost and counts what is left when the organizations cannot be counted, and answers 2', async () => {
    const p = ports({
      organizationCount: () => Promise.reject(new Error('gone')),
      auditLost: () => 1
    })

    expect(await runSealedSweep(APPLY, p)).toBe(2)

    expect(p.lines.join('\n')).toContain('the organizations could not be counted')
    expect(p.lines.join('\n')).toContain('1 audit entries could not be written')
    expect(p.calls).toContain('verdict')
  })

  it('answers 2, says what was lost and counts what is left when a later page of organizations cannot be read', async () => {
    const p = ports({
      organizationPages: async function* () {
        yield ['org-a']
        await Promise.resolve()
        throw new Error('connection lost')
      },
      auditLost: () => 3
    })

    expect(await runSealedSweep(APPLY, p)).toBe(2)

    expect(p.calls).toEqual(['credentials:org-a:false', 'fiscal:org-a', 'verdict'])
    const said = p.lines.join('\n')
    expect(said).toContain('the organizations could not be listed: Error')
    expect(said).toContain('1 of 2 organizations were swept: run again')
    expect(said).toContain('3 audit entries could not be written')
  })

  it('keeps the 2 of the pages when everything swept before them was clean and the verdict is 0', async () => {
    const p = ports({
      organizationPages: async function* () {
        yield ['org-a', 'org-b']
        await Promise.resolve()
        throw new Error('connection lost')
      }
    })

    expect(await runSealedSweep(APPLY, p)).toBe(2)
  })

  it('sweeps only the organizations it was given', async () => {
    const p = ports()

    await runSealedSweep({ ...APPLY, organizations: ['org-b'] }, p)

    expect(p.calls).toEqual(['credentials:org-b:false', 'fiscal:org-b', 'verdict'])
  })

  it('writes nothing in a dry run: only the verdict is asked for, even with the switch off', async () => {
    const p = ports({ switchOn: false, verdict: () => Promise.resolve(1) })

    expect(await runSealedSweep({ ...APPLY, apply: false }, p)).toBe(1)

    expect(p.calls).toEqual([])
  })

  it('refuses to apply with the switch off, and says which one', async () => {
    const p = ports({ switchOn: false })

    expect(await runSealedSweep(APPLY, p)).toBe(2)

    expect(p.calls).toEqual([])
    expect(p.lines.join('\n')).toContain('SEALED_BINDING_ENABLED')
  })

  it('refuses a rotation without a previous key', async () => {
    const p = ports()

    expect(await runSealedSweep({ ...APPLY, rotate: true }, p)).toBe(2)

    expect(p.calls).toEqual([])
    expect(p.lines.join('\n')).toContain('CREDENTIALS_ENCRYPTION_KEY_PREVIOUS')
  })

  it('asks the credentials for a rotation when told to', async () => {
    const p = ports({ previousKey: true, deployedKey: () => Promise.resolve('current') })

    await runSealedSweep({ organizations: ['org-a'], apply: true, rotate: true }, p)

    expect(p.calls).toContain('credentials:org-a:true')
  })

  it.each([
    ['previous', 'no api or worker has started'],
    ['other', 'neither'],
    ['none', 'QUEUE_PREFIX'],
    ['unreachable', 'could not be read']
  ] as const)(
    'with a previous key held writes nothing when the memory of the key is %s, and says so',
    async (state, said) => {
      const p = ports({ previousKey: true, deployedKey: () => Promise.resolve(state) })

      expect(await runSealedSweep(APPLY, p)).toBe(2)

      expect(p.calls).toEqual([])
      expect(p.lines.join('\n')).toContain(said)
    }
  )

  it('does not ask for the memory of the key without a previous one: a wrong key then opens nothing and writes nothing', async () => {
    const p = ports({ deployedKey: () => Promise.reject(new Error('asked')) })

    expect(await runSealedSweep(APPLY, p)).toBe(0)
  })

  it('refuses an organization that does not exist before touching any', async () => {
    const p = ports({ organizationExists: id => Promise.resolve(id !== 'nope') })

    expect(await runSealedSweep({ ...APPLY, organizations: ['org-a', 'nope'] }, p)).toBe(2)

    expect(p.calls).toEqual([])
  })

  it('goes on while a pass hit its cap and made progress', async () => {
    const answers = [pass({ resealed: 5, truncated: true }), pass({ masked: 1, truncated: true })]
    let asked = 0
    const p = ports({
      fiscal: () => {
        asked += 1
        return Promise.resolve(answers.shift() ?? pass({ resealed: 1 }))
      }
    })

    expect(await runSealedSweep({ ...APPLY, organizations: ['org-a'] }, p)).toBe(0)

    expect(asked).toBe(3)
  })

  it('stops a capped pass that makes no progress, and does not answer success even with a clean count', async () => {
    let asked = 0
    const p = ports({
      credentials: () => {
        asked += 1
        if (asked > 5) throw new Error('the loop did not stop')
        return Promise.resolve(pass({ truncated: true }))
      }
    })

    expect(await runSealedSweep({ ...APPLY, organizations: ['org-a'] }, p)).toBe(1)

    expect(asked).toBe(1)
  })

  it('answers 1 when a value could not be sealed, and names the code and not a value', async () => {
    const p = ports({ credentials: () => Promise.resolve(pass({ failed: { key_mismatch: 2 } })) })

    expect(await runSealedSweep({ ...APPLY, organizations: ['org-a'] }, p)).toBe(1)

    expect(p.lines.join('\n')).toContain('key_mismatch')
  })

  it('answers 1 when a row changed meanwhile: the count of formats cannot see a value left under the previous key', async () => {
    const p = ports({ fiscal: () => Promise.resolve(pass({ conflicts: 1 })) })

    expect(await runSealedSweep({ ...APPLY, organizations: ['org-a'] }, p)).toBe(1)
  })

  it('takes the verdict over its own report: values left mean 1', async () => {
    expect(await runSealedSweep(APPLY, ports({ verdict: () => Promise.resolve(1) }))).toBe(1)
  })

  it('goes on with the next organization after one fails, answers 2 and prints no message of the error', async () => {
    const p = ports({
      credentials: organizationId =>
        organizationId === 'org-a'
          ? Promise.reject(new TypeError('row (secret-value)'))
          : Promise.resolve(pass())
    })

    expect(await runSealedSweep(APPLY, p)).toBe(2)

    expect(p.calls).toContain('fiscal:org-b')
    expect(p.lines.join('\n')).toContain('TypeError')
    expect(p.lines.join('\n')).not.toContain('secret-value')
  })
})
