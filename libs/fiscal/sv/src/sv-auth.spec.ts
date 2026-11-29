import { FiscalEnvironment, type LoginRefusalMemory } from '@platform/core/domain'

import { SvAuthenticator } from './sv-auth'
import { SvAnswerStates, SvAuthentication } from './sv-constants'
import { type SvFetch } from './sv-http'

// The authority locks a user after more than 3 wrong logins (Manual Técnico §1.1): a password it refused is never sent again while the
// memory of the refusal lasts, however many documents ask for the token.

const NIT = '06141234567890'
const PASSWORD = 'not-a-real-password'
const answer = (status: number, body: unknown): ReturnType<SvFetch> =>
  Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) })

const build = (respond: () => ReturnType<SvFetch>) => {
  let now = 1_000_000
  let calls = 0
  const auth = new SvAuthenticator({
    fetch: () => {
      calls += 1
      return respond()
    },
    now: () => now,
    userAgent: 'test',
    timeoutMs: 1000
  })
  return {
    auth,
    calls: () => calls,
    advance: (ms: number) => {
      now += ms
    }
  }
}

describe('SvAuthenticator against wrong credentials', () => {
  it('does not send a refused password again while the memory of the refusal lasts', async () => {
    const t = build(() => answer(401, { status: SvAnswerStates.ERROR }))
    for (let i = 0; i < 10; i += 1) {
      expect(await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
        kind: 'rejected'
      })
    }
    expect(t.calls()).toBe(1)
  })

  it('asks once more only after the memory ended, and that is one call, not a loop', async () => {
    const t = build(() => answer(401, { status: SvAnswerStates.ERROR }))
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    t.advance(SvAuthentication.REJECTED_MEMORY_MS + 1)
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(t.calls()).toBe(2)
  })

  it('shares one login among the documents that wait for the same token', async () => {
    const t = build(() => answer(401, { status: SvAnswerStates.ERROR }))
    await Promise.all(
      Array.from({ length: 5 }, () => t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD))
    )
    expect(t.calls()).toBe(1)
  })

  it('does not remember a fault of the moment as a wrong password', async () => {
    const t = build(() => answer(503, { status: SvAnswerStates.ERROR }))
    expect(await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'unavailable'
    })
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(t.calls()).toBe(2)
  })
})

// The probe of an open contingency asks whether the authority answers now: a token in memory proves nothing, and a refused password is never
// sent again by it either.
describe('SvAuthenticator probe', () => {
  const ok = () => answer(200, { status: SvAnswerStates.OK, body: { token: 'Bearer abc' } })

  it('reaches the authority even when a token is kept, and keeps the new one', async () => {
    const t = build(ok)
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(await t.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
    expect(t.calls()).toBe(2)
    // What the probe got serves the documents that come next
    await t.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(t.calls()).toBe(2)
  })

  it('says unavailable when the authority does not answer, and asks again the next time', async () => {
    const t = build(() => answer(503, { status: SvAnswerStates.ERROR }))
    expect(await t.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'unavailable'
    })
    await t.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(t.calls()).toBe(2)
  })

  it('does not send a password the authority refused, however often it is probed', async () => {
    const t = build(() => answer(401, { status: SvAnswerStates.ERROR }))
    for (let i = 0; i < 5; i += 1) {
      expect(await t.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
        kind: 'rejected'
      })
    }
    expect(t.calls()).toBe(1)
  })

  it('shares one call among probes that run together', async () => {
    const t = build(ok)
    await Promise.all(
      Array.from({ length: 4 }, () => t.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD))
    )
    expect(t.calls()).toBe(1)
  })
})

// The authority counts the wrong logins of every process together: a refusal one process met stops the others, and a memory that fails never
// holds a login back nor makes one be sent again.
describe('SvAuthenticator with the refusals of the deployment shared', () => {
  const refusedAnswer = () => answer(401, { status: SvAnswerStates.ERROR })
  const ok = () => answer(200, { status: SvAnswerStates.OK, body: { token: 'Bearer abc' } })
  const noWait = () => Promise.resolve()

  // The memory of the deployment: the specs of two processes share one
  const sharedMemory = (clock: { now: number } = { now: 1_000_000 }) => {
    const kept = new Map<string, number>()
    const turns = new Set<string>()
    const writes: number[] = []
    const idOf = (environment: string, user: string, password: string) =>
      `${environment}:${user}:${password}`
    const memory: LoginRefusalMemory = {
      refusedFor: (environment, user, password) => {
        const until = kept.get(idOf(environment, user, password))
        return Promise.resolve(until === undefined ? 0 : Math.max(0, until - clock.now))
      },
      refuse: (environment, user, password, ttlMs) => {
        kept.set(idOf(environment, user, password), clock.now + ttlMs)
        writes.push(ttlMs)
        return Promise.resolve()
      },
      takeTurn: (environment, user, password) => {
        const id = idOf(environment, user, password)
        if (turns.has(id)) return Promise.resolve(null)
        turns.add(id)
        return Promise.resolve(`token:${id}`)
      },
      endTurn: (environment, user, password, token) => {
        const id = idOf(environment, user, password)
        if (token === `token:${id}`) turns.delete(id)
        return Promise.resolve()
      }
    }
    return { memory, writes, turns }
  }
  const node = (
    respond: () => ReturnType<SvFetch>,
    refusals: LoginRefusalMemory,
    clock: { now: number } = { now: 1_000_000 }
  ) => {
    let calls = 0
    const auth = new SvAuthenticator({
      fetch: () => {
        calls += 1
        return respond()
      },
      now: () => clock.now,
      userAgent: 'test',
      timeoutMs: 1000,
      refusals,
      sleep: noWait
    })
    return { auth, calls: () => calls }
  }
  const idle: Pick<LoginRefusalMemory, 'takeTurn' | 'endTurn'> = {
    takeTurn: () => Promise.resolve('token'),
    endTurn: () => Promise.resolve()
  }

  it('counts one refusal for two processes: the second never sends the password', async () => {
    const shared = sharedMemory()
    const first = node(refusedAnswer, shared.memory)
    const second = node(refusedAnswer, shared.memory)
    expect(await first.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    expect(await second.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    expect(await second.auth.probe(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    expect(first.calls()).toBe(1)
    expect(second.calls()).toBe(0)
    expect(shared.writes).toEqual([SvAuthentication.REJECTED_MEMORY_MS])
  })

  it('counts one refusal for two processes that ask at the same time: the second waits for the first', async () => {
    const shared = sharedMemory()
    const first = node(refusedAnswer, shared.memory)
    const second = node(refusedAnswer, shared.memory)
    const [a, b] = await Promise.all([
      first.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD),
      second.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    ])
    expect(a).toEqual({ kind: 'rejected' })
    expect(b).toEqual({ kind: 'rejected' })
    expect(first.calls() + second.calls()).toBe(1)
    expect(shared.turns.size).toBe(0)
  })

  it('lets the next process log in once the turn is free and nothing was refused', async () => {
    const shared = sharedMemory()
    const first = node(ok, shared.memory)
    const second = node(ok, shared.memory)
    const [a, b] = await Promise.all([
      first.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD),
      second.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    ])
    expect(a).toEqual({ kind: 'token', token: 'Bearer abc' })
    expect(b).toEqual({ kind: 'token', token: 'Bearer abc' })
    expect(shared.turns.size).toBe(0)
  })

  it('frees the turn when the login fails or the authority does not answer', async () => {
    const shared = sharedMemory()
    const only = node(() => answer(503, { status: SvAnswerStates.ERROR }), shared.memory)
    await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(shared.turns.size).toBe(0)
  })

  it('goes on after waiting for a turn that is never freed, and never takes the turn it did not get', async () => {
    let freed = 0
    const stuck: LoginRefusalMemory = {
      refusedFor: () => Promise.resolve(0),
      refuse: () => Promise.resolve(),
      takeTurn: () => Promise.resolve(null),
      endTurn: () => {
        freed += 1
        return Promise.resolve()
      }
    }
    const only = node(ok, stuck)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
    expect(freed).toBe(0)
  })

  it('reads the refusal once more after a wait with no turn, and never sends a password that was refused meanwhile', async () => {
    let reads = 0
    const lateRefusal: LoginRefusalMemory = {
      // nothing is refused during the wait; the refusal is written in its last moments, and the last read finds it
      refusedFor: () => {
        reads += 1
        return Promise.resolve(
          reads > Math.ceil(2000 / SvAuthentication.TURN_POLL_MS) ? 600_000 : 0
        )
      },
      refuse: () => Promise.resolve(),
      takeTurn: () => Promise.resolve(null),
      endTurn: () => Promise.resolve()
    }
    const only = node(ok, lateRefusal)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    expect(only.calls()).toBe(0)
  })

  it('keeps a refusal learned from others only for what is left of it', async () => {
    const clock = { now: 1_000_000 }
    const shared = sharedMemory(clock)
    const first = node(refusedAnswer, shared.memory, clock)
    const second = node(ok, shared.memory, clock)
    await first.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    clock.now += SvAuthentication.REJECTED_MEMORY_MS - 60_000
    expect(await second.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    // the shared entry ends 60 s later: the local copy must end then too, not 15 minutes after it was learned
    clock.now += 61_000
    expect(await second.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
  })

  it('does not write a refusal for an answer that says nothing about the credentials', async () => {
    const shared = sharedMemory()
    const only = node(() => answer(503, { status: SvAnswerStates.ERROR }), shared.memory)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'unavailable'
    })
    expect(shared.writes).toEqual([])
  })

  it('logs in when the shared memory cannot be read', async () => {
    const down: LoginRefusalMemory = {
      refusedFor: () => Promise.reject(new Error('redis is down')),
      refuse: () => Promise.reject(new Error('redis is down')),
      takeTurn: () => Promise.reject(new Error('redis is down')),
      endTurn: () => Promise.reject(new Error('redis is down'))
    }
    const only = node(ok, down)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
  })

  it('keeps its own memory, and never sends the login again, when the shared one cannot be written', async () => {
    const readOnly: LoginRefusalMemory = {
      ...idle,
      refusedFor: () => Promise.resolve(0),
      refuse: () => Promise.reject(new Error('redis is down'))
    }
    const only = node(refusedAnswer, readOnly)
    for (let i = 0; i < 5; i += 1) {
      expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
        kind: 'rejected'
      })
    }
    expect(only.calls()).toBe(1)
  })

  it('keeps the refusal another process wrote when the shared memory goes down afterwards', async () => {
    let down = false
    const flaky: LoginRefusalMemory = {
      ...idle,
      refusedFor: () =>
        down ? Promise.reject(new Error('redis is down')) : Promise.resolve(600_000),
      refuse: () => Promise.resolve()
    }
    const only = node(ok, flaky)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    down = true
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'rejected'
    })
    expect(only.calls()).toBe(0)
  })

  it('goes on without a shared memory that does not answer in time', async () => {
    const stuck: LoginRefusalMemory = {
      refusedFor: () => new Promise<number>(() => undefined),
      refuse: () => new Promise<void>(() => undefined),
      takeTurn: () => new Promise<string | null>(() => undefined),
      endTurn: () => new Promise<void>(() => undefined)
    }
    const only = node(ok, stuck)
    expect(await only.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
  })

  it('does not take a refusal of another password for its own', async () => {
    const shared = sharedMemory()
    const first = node(refusedAnswer, shared.memory)
    const second = node(ok, shared.memory)
    await first.auth.login(FiscalEnvironment.SANDBOX, NIT, PASSWORD)
    expect(await second.auth.login(FiscalEnvironment.SANDBOX, NIT, 'another-password')).toEqual({
      kind: 'token',
      token: 'Bearer abc'
    })
  })
})
