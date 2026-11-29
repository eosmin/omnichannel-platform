import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { producerOnlyFor } from './queue-producer-role'

describe('producerOnlyFor', () => {
  it('is true for the api, which only enqueues', () => {
    expect(producerOnlyFor('api')).toBe(true)
  })

  it('is false for the worker, whose blocking connections must survive a restart of Redis', () => {
    expect(producerOnlyFor('worker')).toBe(false)
  })

  it('is false for a role that is not the api: only the api gives up the offline queue', () => {
    expect(producerOnlyFor('')).toBe(false)
    expect(producerOnlyFor('API')).toBe(false)
    expect(producerOnlyFor('anything')).toBe(false)
  })
})

// The module loads the env when it is imported, which a unit spec must not do (CI has no DATABASE_URL): its source is read instead, as the
// markers of the listeners of events are. Removing the line (the api hangs again) or deciding it by hand (the worker loses its offline
// queue) fails here.
describe('QueuesPlatformModule', () => {
  // Whitespace normalised: Prettier may split the line
  const source = readFileSync(join(__dirname, 'queues-platform.module.ts'), 'utf8').replace(
    /\s+/g,
    ' '
  )

  it('decides producerOnly with producerOnlyFor and the role of the env', () => {
    expect(source).toMatch(/producerOnly:\s*producerOnlyFor\(\s*env\.APP_ROLE\s*\)/)
  })

  it('does not compare the role by hand', () => {
    expect(source).not.toMatch(/AppRoles/)
    expect(source).not.toMatch(/APP_ROLE\s*[=!]==/)
  })
})
