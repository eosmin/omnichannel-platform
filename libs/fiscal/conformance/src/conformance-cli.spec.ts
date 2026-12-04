import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ConformanceLeakError,
  ConformanceOutcome,
  type ConformanceReport
} from '@platform/fiscal/sdk'
import {
  SvConformanceDefaults,
  SvSandboxConfirmation,
  SvSandboxEnvNames
} from '@platform/fiscal/sv'

import { ConformanceExit, runConformanceCli, signerUrlProblem } from './conformance-cli'

// The gates of the tool that can send documents to the sandbox of the tax authority: what it refuses, what it prints and what it writes.
// Nothing here sends anything: every case that would send is refused before a provider is made, or runs the simulator.

const SECRETS = {
  api: 'api-password-SECRET-1',
  key: 'key-password-SECRET-2',
  taxId: '0614-010101-101-1',
  receiverTaxId: '0614-020202-102-2',
  receiverName: 'Cliente Real S.A. de C.V.',
  receiverRegistration: '765432-1'
}
const FULL: Record<string, string> = {
  [SvSandboxEnvNames.CONFIRM]: SvSandboxConfirmation,
  [SvSandboxEnvNames.SIGNER_URL]: 'http://signer.internal:8113',
  [SvSandboxEnvNames.TAX_ID]: SECRETS.taxId,
  [SvSandboxEnvNames.API_PASSWORD]: SECRETS.api,
  [SvSandboxEnvNames.KEY_PASSWORD]: SECRETS.key,
  [SvSandboxEnvNames.LEGAL_NAME]: 'Mi Empresa S.A.',
  [SvSandboxEnvNames.REGISTRATION]: '123456-7',
  [SvSandboxEnvNames.ACTIVITY]: '47119',
  [SvSandboxEnvNames.ESTABLISHMENT_CODE]: 'M001',
  [SvSandboxEnvNames.ESTABLISHMENT_TYPE]: '02',
  [SvSandboxEnvNames.POINT_OF_SALE_CODE]: 'P001',
  [SvSandboxEnvNames.DEPARTMENT]: '06',
  [SvSandboxEnvNames.MUNICIPALITY]: '23',
  [SvSandboxEnvNames.DISTRICT]: '01',
  [SvSandboxEnvNames.COMPLEMENT]: 'Calle 1',
  [SvSandboxEnvNames.PHONE]: '22220000',
  [SvSandboxEnvNames.EMAIL]: 'yo@example.test',
  [SvSandboxEnvNames.RESPONSIBLE_NAME]: 'Ana Pérez',
  [SvSandboxEnvNames.RESPONSIBLE_ID_TYPE]: '13',
  [SvSandboxEnvNames.RESPONSIBLE_ID_NUMBER]: '012345678',
  [SvSandboxEnvNames.RECEIVER_TAX_ID]: SECRETS.receiverTaxId,
  [SvSandboxEnvNames.RECEIVER_REGISTRATION]: SECRETS.receiverRegistration,
  [SvSandboxEnvNames.RECEIVER_NAME]: SECRETS.receiverName,
  [SvSandboxEnvNames.RECEIVER_ACTIVITY]: '47119'
}
const NO_RECEIVER = Object.fromEntries(
  Object.entries(FULL).filter(([name]) => !name.startsWith('DTE_SANDBOX_RECEIVER_'))
)

// A day in the middle of a month: no test of the gates of a real send depends on the day it runs
const MID_MONTH = new Date('2026-12-15T18:00:00.000Z')

function harness(now: Date = MID_MONTH) {
  const out: string[] = []
  const err: string[] = []
  const files = new Map<string, string>()
  return {
    out,
    err,
    files,
    io: {
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
      write: (path: string, text: string) => files.set(path, text),
      now: () => now
    },
    everything: () => [...out, ...err, ...files.values()].join('')
  }
}

describe('the conformance tool refuses what it does not know', () => {
  it.each([
    ['an option that does not exist (a typo of a safety switch)', ['--dryrun']],
    ['a word that is no option', ['sandbox']],
    ['an option with no value', ['--out']],
    ['an option whose value is another option', ['--out', '--json']],
    ['a provider it does not know', ['--provider', 'other']],
    ['a seed that is not a whole number', ['--seed', '12abc']],
    ['a batch with characters it does not take', ['--batch', 'a b']],
    ['a count it does not know', ['--counts', 'toString=1']],
    ['a count that is not a number', ['--counts', 'invoices=many']],
    ['a count with two equals signs', ['--counts', 'invoices=90=5']],
    ['a value option given twice', ['--provider', 'simulator', '--provider', 'sv']],
    ['a batch given twice', ['--batch', 'b1', '--batch', 'b2']],
    ['a name of the prototype of an object as a count', ['--counts', 'constructor=1']],
    ['a name given twice', ['--counts', 'invoices=9,invoices=10']],
    ['a count a thousand times too big', ['--counts', 'invoices=9999']],
    ['more contingencies than the limit', ['--counts', 'contingencies=21']]
  ])('%s', async (_label, args) => {
    const h = harness()
    expect(await runConformanceCli(args, {}, h.io)).toBe(ConformanceExit.REFUSED)
    expect(h.out).toEqual([])
  })

  it('refuses a dry run too where NODE_ENV is production when the environment of the owner is set', async () => {
    const h = harness()
    expect(
      await runConformanceCli(
        ['--provider', 'sv', '--dry-run'],
        { ...FULL, NODE_ENV: 'production' },
        h.io
      )
    ).toBe(ConformanceExit.REFUSED)
    // With nothing set a dry run is inert and is not refused
    const inert = harness()
    expect(
      await runConformanceCli(
        ['--provider', 'sv', '--dry-run'],
        { NODE_ENV: 'production' },
        inert.io
      )
    ).toBe(ConformanceExit.OK)
  })

  it('refuses a typo of --dry-run with the whole environment set, and sends nothing', async () => {
    const h = harness()
    expect(await runConformanceCli(['--provider', 'sv', '--dryrun'], FULL, h.io)).toBe(
      ConformanceExit.REFUSED
    )
    expect(h.out).toEqual([])
  })
})

describe('the gates of a real send', () => {
  it('refuses with nothing set, and lists the names, never a value', async () => {
    const h = harness()
    expect(await runConformanceCli(['--provider', 'sv'], {}, h.io)).toBe(ConformanceExit.REFUSED)
    const text = h.err.join('')
    expect(text).toContain(SvSandboxEnvNames.API_PASSWORD)
    expect(text).toContain(`${SvSandboxEnvNames.CONFIRM}=${SvSandboxConfirmation}`)
  })

  it('refuses without the confirmation of the owner, whatever else is set, and prints no value', async () => {
    const rest = Object.fromEntries(
      Object.entries(FULL).filter(([name]) => name !== SvSandboxEnvNames.CONFIRM)
    )
    const h = harness()
    expect(await runConformanceCli(['--provider', 'sv'], rest, h.io)).toBe(ConformanceExit.REFUSED)
    for (const secret of Object.values(SECRETS)) expect(h.everything()).not.toContain(secret)
  })

  // El Salvador is UTC-6 all year: its midnight is 06:00 UTC, and the guard holds the first 30 minutes of the month
  it.each([
    ['the first second of a month', '2026-12-01T06:00:00.000Z'],
    ['the last millisecond of the window', '2026-12-01T06:29:59.999Z'],
    ['the first minutes of a year', '2027-01-01T06:10:00.000Z']
  ])('refuses a real send in %s, before it reads the environment', async (_name, moment) => {
    const h = harness(new Date(moment))
    expect(await runConformanceCli(['--provider', 'sv'], FULL, h.io)).toBe(ConformanceExit.REFUSED)
    expect(h.err.join('')).toContain('first minutes of a month')
  })

  it.each([
    ['the last millisecond of the month before', '2026-12-01T05:59:59.999Z'],
    ['the first millisecond after the window', '2026-12-01T06:30:00.000Z'],
    ['a day in the middle of the month', '2026-12-15T18:00:00.000Z']
  ])('does not hold a real send back in %s', async (_name, moment) => {
    const h = harness(new Date(moment))
    // Nothing set: the run is refused by the environment, which proves the guard of the month let it by
    expect(await runConformanceCli(['--provider', 'sv'], {}, h.io)).toBe(ConformanceExit.REFUSED)
    expect(h.err.join('')).not.toContain('first minutes of a month')
    expect(h.err.join('')).toContain(SvSandboxEnvNames.API_PASSWORD)
  })

  it('holds a dry run back for nothing in the first minutes of a month', async () => {
    const h = harness(new Date('2026-12-01T06:10:00.000Z'))
    expect(await runConformanceCli(['--provider', 'sv', '--dry-run'], {}, h.io)).toBe(
      ConformanceExit.OK
    )
    expect(h.err.join('')).not.toContain('first minutes of a month')
  })

  it('refuses where NODE_ENV is production, with everything set and confirmed', async () => {
    const h = harness()
    expect(
      await runConformanceCli(['--provider', 'sv'], { ...FULL, NODE_ENV: 'production' }, h.io)
    ).toBe(ConformanceExit.REFUSED)
    expect(h.err.join('')).toContain('NODE_ENV')
  })

  it('refuses a signing service on a public host over http, and one with a user in its address, before a provider is made', async () => {
    for (const url of [
      'http://signer.example.com:8113',
      'http://user:pw@signer.internal:8113',
      'ftp://signer',
      'not a url'
    ]) {
      const h = harness()
      const code = await runConformanceCli(
        ['--provider', 'sv'],
        { ...FULL, [SvSandboxEnvNames.SIGNER_URL]: url },
        h.io
      )
      expect(code).toBe(ConformanceExit.REFUSED)
      expect(h.everything()).not.toContain('pw')
      expect(h.everything()).not.toContain(url)
    }
  })

  it('knows a private signing service from a public one', () => {
    for (const ok of [
      'http://signer:8113',
      'http://127.0.0.1:8113',
      'http://localhost:8113',
      'http://10.0.0.5:8113',
      'http://192.168.1.7:8113',
      'http://172.20.0.3:8113',
      'http://signer.internal:8113',
      'https://signer.example.com'
    ]) {
      expect(signerUrlProblem(ok)).toBeNull()
    }
    for (const bad of [
      'http://signer.example.com',
      'http://8.8.8.8:8113',
      'http://172.32.0.1',
      // Names that only begin like a private address, and addresses of the public internet written in IPv6
      'http://10.attacker.com',
      'http://127.evil.net',
      'http://192.168.evil.org',
      'http://[2001:4860:4860::8888]:8113'
    ]) {
      expect(signerUrlProblem(bad)).not.toBeNull()
    }
    expect(signerUrlProblem('http://[::1]:8113')).toBeNull()
    expect(signerUrlProblem('http://[fd00::1]:8113')).toBeNull()
  })
})

describe('what the tool runs and prints', () => {
  it('prints the names it reads with --help-env, and no value', async () => {
    const h = harness()
    expect(await runConformanceCli(['--help-env'], FULL, h.io)).toBe(ConformanceExit.OK)
    expect(h.out.join('')).toContain(SvSandboxEnvNames.KEY_PASSWORD)
    for (const secret of Object.values(SECRETS)) expect(h.everything()).not.toContain(secret)
  })

  it('makes a dry run of the plan of the provider with no environment, sending nothing', async () => {
    const h = harness()
    const code = await runConformanceCli(['--provider', 'sv', '--dry-run'], {}, h.io)
    expect(code).toBe(ConformanceExit.OK)
    expect(h.out.join('')).toContain('dry run: nothing was sent')
    expect(h.out.join('')).toContain(
      'minimum (accepted of planned): invoice 0/90, tax_credit 0/75, credit_note 0/50'
    )
    // The number to start the next run from: the series of the invoices holds the minimum and the documents made for the other tests
    expect(h.out.join('')).toMatch(/next --offset: 1\d\d /)
  })

  it('runs through the simulator by default, and writes a report with no document, no number and no secret', async () => {
    const h = harness()
    const code = await runConformanceCli(
      [
        '--out',
        'report.json',
        '--counts',
        'invoices=5,taxCredits=4,creditNotes=2,voids=1,contingencies=1'
      ],
      {},
      h.io
    )
    expect(code).toBe(ConformanceExit.OK)
    const report = h.files.get('report.json') ?? ''
    expect(JSON.parse(report)).toHaveProperty('steps')
    expect(report).not.toMatch(/[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}/)
    expect(report).not.toContain('example.test')
    expect(h.out.join('')).toContain('not counted for this provider')
  })

  it('takes the count of debit notes, and refuses one above the limit', async () => {
    const ok = harness()
    const code = await runConformanceCli(
      [
        '--out',
        'r.json',
        '--counts',
        'invoices=2,taxCredits=2,debitNotes=2,voids=0,contingencies=0'
      ],
      {},
      ok.io
    )
    expect(code).toBe(ConformanceExit.OK)
    const steps = (JSON.parse(ok.files.get('r.json') ?? '{}') as { steps: { kind: string }[] })
      .steps
    expect(steps.filter(step => step.kind === 'debit_note')).toHaveLength(2)
    const refused = harness()
    expect(await runConformanceCli(['--counts', 'debitNotes=501'], {}, refused.io)).toBe(
      ConformanceExit.REFUSED
    )
  })

  it('takes the count of remission notes, and refuses one above the limit', async () => {
    const ok = harness()
    const code = await runConformanceCli(
      [
        '--out',
        'r.json',
        '--counts',
        'invoices=2,taxCredits=2,remissionNotes=3,voids=0,contingencies=0'
      ],
      {},
      ok.io
    )
    expect(code).toBe(ConformanceExit.OK)
    const steps = (JSON.parse(ok.files.get('r.json') ?? '{}') as { steps: { id: string }[] }).steps
    expect(steps.filter(step => step.id.startsWith('NR-'))).toHaveLength(3)
    const refused = harness()
    expect(await runConformanceCli(['--counts', 'remissionNotes=501'], {}, refused.io)).toBe(
      ConformanceExit.REFUSED
    )
  })

  it('takes the count of events of return, five when not said, and refuses one above the limit', async () => {
    const idsOf = async (counts: string): Promise<string[]> => {
      const h = harness()
      expect(await runConformanceCli(['--out', 'r.json', '--counts', counts], {}, h.io)).toBe(
        ConformanceExit.OK
      )
      return (JSON.parse(h.files.get('r.json') ?? '{}') as { steps: { id: string }[] }).steps.map(
        step => step.id
      )
    }
    const none =
      'invoices=0,taxCredits=0,remissionNotes=0,excludedSubjects=0,voids=0,contingencies=0'
    expect(await idsOf(none)).toHaveLength(10)
    expect(await idsOf(`${none},returns=1`)).toEqual(['RET-001-INVOICE', 'RET-001'])
    expect(await idsOf(`${none.replace('invoices=0', 'invoices=1')},returns=0`)).toEqual([
      'INV-001'
    ])
    const refused = harness()
    expect(await runConformanceCli(['--counts', 'returns=21'], {}, refused.io)).toBe(
      ConformanceExit.REFUSED
    )
  })

  it('takes the count of purchases from excluded subjects, and refuses one above the limit', async () => {
    const ok = harness()
    const code = await runConformanceCli(
      [
        '--out',
        'r.json',
        '--counts',
        'invoices=2,taxCredits=2,excludedSubjects=3,voids=0,contingencies=0'
      ],
      {},
      ok.io
    )
    expect(code).toBe(ConformanceExit.OK)
    const steps = (JSON.parse(ok.files.get('r.json') ?? '{}') as { steps: { id: string }[] }).steps
    expect(steps.filter(step => step.id.startsWith('FSE-'))).toHaveLength(3)
    const refused = harness()
    expect(await runConformanceCli(['--counts', 'excludedSubjects=501'], {}, refused.io)).toBe(
      ConformanceExit.REFUSED
    )
  })

  it('writes the report where it is told in a real folder too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conformance-'))
    try {
      const { writeFileSync } = await import('node:fs')
      const h = harness()
      const path = join(dir, 'r.json')
      await runConformanceCli(
        [
          '--counts',
          'invoices=2,taxCredits=1,creditNotes=1,voids=0,contingencies=0',
          '--out',
          path
        ],
        {},
        {
          ...h.io,
          write: (target, text) => writeFileSync(target, text)
        }
      )
      expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveProperty('minimum')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// The counts of a real send name every part: the ones the spec gives, and the minimum of each other one
const everyPart = (...given: string[]): string => {
  const parts: Record<string, string> = {}
  for (const [name, value] of Object.entries(SvConformanceDefaults)) {
    if (name !== 'deferredPerContingency') parts[name] = String(value)
  }
  for (const part of given.join(',').split(',')) {
    const [name = '', value = ''] = part.split('=')
    parts[name] = value
  }
  return Object.entries(parts)
    .map(([name, value]) => `${name}=${value}`)
    .join(',')
}

const reportOf = (over: Partial<ConformanceReport> = {}): ConformanceReport => ({
  mode: 'live',
  batch: 'b1',
  documents: {},
  unbuilt: {},
  minimum: {
    invoice: { planned: 90, accepted: 90 },
    tax_credit: { planned: 75, accepted: 75 },
    credit_note: { planned: 50, accepted: 50 },
    debit_note: { planned: 25, accepted: 25 },
    remission_note: { planned: 50, accepted: 50 },
    excluded_subject: { planned: 25, accepted: 25 },
    return: { planned: 5, accepted: 5 }
  },
  voids: { planned: 5, done: 5, refused: 0 },
  contingencies: { planned: 5, reported: 5, refused: 0, deferred: 10, deferredAccepted: 10 },
  tags: {},
  codes: {},
  steps: [],
  ...over
})

describe('the taxpayer that receives the documents of a real run', () => {
  const nothingLeaks = (text: string): void => {
    for (const value of Object.values(SECRETS)) expect(text).not.toContain(value)
  }
  const never = () => Promise.reject(new Error('nothing may be sent'))

  it.each(['taxCredits=1', 'remissionNotes=1'])(
    'is asked for before anything is sent when the plan holds %s, naming the variables',
    async wanted => {
      const h = harness()
      const code = await runConformanceCli(
        [
          '--provider',
          'sv',
          '--counts',
          everyPart(`invoices=0,taxCredits=0,remissionNotes=0`, wanted)
        ],
        NO_RECEIVER,
        h.io,
        { runner: never }
      )
      expect(code).toBe(ConformanceExit.REFUSED)
      expect(h.err.join('')).toContain(SvSandboxEnvNames.RECEIVER_TAX_ID)
      expect(h.err.join('')).toContain(SvSandboxEnvNames.RECEIVER_ACTIVITY)
      nothingLeaks(h.everything())
    }
  )

  it('is not asked for by a run with no document of a taxpayer', async () => {
    const h = harness()
    let sent = 0
    await runConformanceCli(
      ['--provider', 'sv', '--counts', everyPart('taxCredits=0,remissionNotes=0')],
      NO_RECEIVER,
      h.io,
      {
        runner: steps => {
          sent = steps.length
          return Promise.resolve(reportOf())
        }
      }
    )
    expect(sent).toBeGreaterThan(0)
  })

  it('is refused when it is half written, whatever the plan holds', async () => {
    const h = harness()
    const code = await runConformanceCli(
      ['--provider', 'sv', '--counts', everyPart('taxCredits=0,remissionNotes=0')],
      { ...NO_RECEIVER, [SvSandboxEnvNames.RECEIVER_TAX_ID]: SECRETS.receiverTaxId },
      h.io,
      { runner: never }
    )
    expect(code).toBe(ConformanceExit.REFUSED)
    expect(h.err.join('')).toContain(SvSandboxEnvNames.RECEIVER_NAME)
    expect(h.err.join('')).toContain('unset all of its names')
    expect(h.err.join('')).not.toContain('--counts')
    nothingLeaks(h.everything())
  })

  it('receives the documents of the plan, and its values are searched for in the report and never printed', async () => {
    const h = harness()
    let received: unknown
    let held: readonly string[] = []
    await runConformanceCli(['--provider', 'sv', '--json', '--out', 'r.json'], FULL, h.io, {
      runner: (steps, options) => {
        const step = steps.find(one => one.id === 'CCF-001')
        received = step !== undefined && 'input' in step ? step.input.receiver.taxId : null
        held = options.secrets ?? []
        return Promise.resolve(reportOf())
      }
    })
    expect(received).toBe(SECRETS.receiverTaxId)
    expect(held).toEqual(
      expect.arrayContaining([
        SECRETS.receiverTaxId,
        SECRETS.receiverRegistration,
        SECRETS.receiverName
      ])
    )
    nothingLeaks(h.everything())
  })

  it('refuses before sending a batch name that holds a value the report is searched for: it would withhold the report afterwards', async () => {
    const h = harness()
    const code = await runConformanceCli(['--provider', 'sv', '--batch', 'x7654321'], FULL, h.io, {
      runner: never
    })
    expect(code).toBe(ConformanceExit.REFUSED)
    expect(h.err.join('')).toContain('--batch')
    expect(h.everything()).not.toContain('7654321')
  })

  it('is not needed by a dry run', async () => {
    const h = harness()
    const code = await runConformanceCli(['--provider', 'sv', '--dry-run'], NO_RECEIVER, h.io)
    expect(code).toBe(ConformanceExit.OK)
  })
})

describe('the exit codes of a run, with a runner that sends nothing', () => {
  const live = ['--provider', 'sv']

  it('exits 0 when a real run reaches the minimum, and says so', async () => {
    const h = harness()
    const code = await runConformanceCli(live, FULL, h.io, {
      runner: () => Promise.resolve(reportOf())
    })
    expect(code).toBe(ConformanceExit.OK)
    expect(h.out.join('')).toContain('the minimum is reached')
  })

  it('exits 1 when a real run falls short, and says what is missing', async () => {
    const h = harness()
    const short = reportOf({
      minimum: {
        invoice: { planned: 90, accepted: 80 },
        tax_credit: { planned: 75, accepted: 75 },
        credit_note: { planned: 50, accepted: 50 },
        debit_note: { planned: 25, accepted: 25 },
        remission_note: { planned: 50, accepted: 50 },
        excluded_subject: { planned: 25, accepted: 25 },
        return: { planned: 5, accepted: 5 }
      }
    })
    const code = await runConformanceCli(live, FULL, h.io, { runner: () => Promise.resolve(short) })
    expect(code).toBe(ConformanceExit.INCOMPLETE)
    expect(h.out.join('')).toContain('still missing invoice 10')
  })

  it('exits 1 when the minimum is reached but something else failed', async () => {
    const h = harness()
    const broken = reportOf({
      steps: [
        {
          id: 'VOID-1',
          kind: 'void',
          documentType: null,
          outcome: ConformanceOutcome.VOID_REFUSED,
          code: '053'
        }
      ]
    })
    const code = await runConformanceCli(live, FULL, h.io, {
      runner: () => Promise.resolve(broken)
    })
    expect(code).toBe(ConformanceExit.INCOMPLETE)
  })

  it('judges a reduced run against the minimum of the authority, not against what was asked of it', async () => {
    const h = harness()
    const reduced = reportOf({
      minimum: {
        invoice: { planned: 1, accepted: 1 },
        tax_credit: { planned: 1, accepted: 1 },
        credit_note: { planned: 1, accepted: 1 }
      },
      voids: { planned: 0, done: 0, refused: 0 },
      contingencies: { planned: 0, reported: 0, refused: 0, deferred: 0, deferredAccepted: 0 }
    })
    const code = await runConformanceCli(
      [
        ...live,
        '--counts',
        everyPart(
          'invoices=1,taxCredits=1,creditNotes=1,debitNotes=0,remissionNotes=0',
          'excludedSubjects=0,returns=0,voids=0,contingencies=0'
        )
      ],
      FULL,
      h.io,
      { runner: () => Promise.resolve(reduced) }
    )
    expect(code).toBe(ConformanceExit.INCOMPLETE)
    expect(h.out.join('')).not.toContain('the minimum is reached')
  })

  it('withholds the report and prints only numbers when a secret was found in it', async () => {
    const h = harness()
    const code = await runConformanceCli(live, FULL, h.io, {
      runner: () =>
        Promise.reject(
          new ConformanceLeakError({
            steps: 10,
            accepted: 7,
            refused: 1,
            unavailable: 2,
            voided: 0,
            contingenciesReported: 0
          })
        )
    })
    expect(code).toBe(ConformanceExit.LEAK)
    expect(h.err.join('')).toContain('"accepted":7')
    for (const secret of Object.values(SECRETS)) expect(h.everything()).not.toContain(secret)
    expect(h.out).toEqual([])
  })

  it('gives the run the reader of the refusals of the provider', async () => {
    const h = harness()
    let read: readonly string[] | undefined
    await runConformanceCli(live, FULL, h.io, {
      runner: (_steps, options) => {
        read = options.refusalNotes?.({
          descripcionMsg: '[receptor.direccion.distrito] VALOR NO ES PERMITIDO',
          observaciones: ['[emisor.nombre] MI EMPRESA NO COINCIDE']
        })
        return Promise.resolve(reportOf())
      }
    })
    expect(read).toEqual(['[receptor.direccion.distrito] VALOR NO ES PERMITIDO', '[emisor.nombre]'])
  })

  it('prints only the name of an error that breaks the run, never its message', async () => {
    const h = harness()
    const code = await runConformanceCli(live, FULL, h.io, {
      runner: () => Promise.reject(new TypeError(`bad ${SECRETS.api} ${SECRETS.taxId}`))
    })
    expect(code).toBe(ConformanceExit.FAILED)
    expect(h.err.join('')).toContain('TypeError')
    for (const secret of Object.values(SECRETS)) expect(h.everything()).not.toContain(secret)
  })

  it('makes a dry run with the whole environment set without sending: the real signer is only made, never called', async () => {
    const h = harness()
    const report = reportOf({ mode: 'dry_run', steps: [] })
    const code = await runConformanceCli([...live, '--dry-run'], FULL, h.io, {
      runner: () => Promise.resolve(report)
    })
    expect(code).toBe(ConformanceExit.OK)
    expect(h.out.join('')).toContain('dry run: nothing was sent')
  })
})

describe('a real send that names only some of its counts', () => {
  const never = () => Promise.reject(new Error('nothing may be sent'))

  // A part not written is sent whole: a variable of the shell that lost its first lines would send every minimum
  it.each(['returns=4', 'invoices=0,returns=4', 'deferredPerContingency=1'])(
    'is refused before anything is sent, naming what %s leaves out',
    async counts => {
      const h = harness()
      const code = await runConformanceCli(['--provider', 'sv', '--counts', counts], FULL, h.io, {
        runner: never
      })
      expect(code).toBe(ConformanceExit.REFUSED)
      expect(h.err.join('')).toContain('creditNotes')
    }
  )

  it('is taken by a dry run and by the simulator, which send nothing', async () => {
    for (const args of [['--provider', 'sv', '--dry-run'], []]) {
      const h = harness()
      expect(await runConformanceCli([...args, '--counts', 'returns=1'], {}, h.io, {})).not.toBe(
        ConformanceExit.REFUSED
      )
    }
  })
})
