import type * as adapter from '@prisma/adapter-pg'

import { PrismaService } from './prisma.service'

// What every pool of the service is opened with, read where the pg pool is built: the adapter records the options it is given and
// still builds the real one, so no database is needed. The wait for a connection must reach BOTH pools (the primary and the replica):
// a replica that waits for ever hangs the reads that go there under the same saturation
const seen: Record<string, unknown>[] = []

jest.mock('@prisma/adapter-pg', () => {
  const actual = jest.requireActual<typeof adapter>('@prisma/adapter-pg')
  class RecordingPrismaPg extends actual.PrismaPg {
    constructor(config: ConstructorParameters<typeof adapter.PrismaPg>[0]) {
      super(config)
      seen.push(config as unknown as Record<string, unknown>)
    }
  }
  return { ...actual, PrismaPg: RecordingPrismaPg }
})

const PRIMARY = 'postgresql://app@db-primary/platform'
const REPLICA = 'postgresql://ro@db-replica/platform'

function poolsOf(options: ConstructorParameters<typeof PrismaService>[0]) {
  seen.length = 0
  void new PrismaService(options)
  return Object.fromEntries(
    seen.map(config => [new URL(String(config.connectionString)).hostname, config])
  )
}

describe('the options of the pools of PrismaService', () => {
  it('gives the primary and the replica the same wait for a connection and the same size', () => {
    const pools = poolsOf({
      databaseUrl: PRIMARY,
      replicaUrl: REPLICA,
      poolSize: 7,
      connectionTimeoutMillis: 5_000
    })

    expect(Object.keys(pools).sort()).toEqual(['db-primary', 'db-replica'])
    expect(pools['db-primary']).toMatchObject({ max: 7, connectionTimeoutMillis: 5_000 })
    expect(pools['db-replica']).toMatchObject({ max: 7, connectionTimeoutMillis: 5_000 })
  })

  it('sets no wait at all when none is given (the worker): the pool of pg waits as it always did', () => {
    const pools = poolsOf({ databaseUrl: PRIMARY, replicaUrl: REPLICA, poolSize: 7 })

    for (const pool of Object.values(pools)) {
      expect(pool).toMatchObject({ max: 7 })
      expect(pool).not.toHaveProperty('connectionTimeoutMillis')
    }
  })

  it('opens one pool when there is no replica', () => {
    const pools = poolsOf({ databaseUrl: PRIMARY, connectionTimeoutMillis: 5_000 })

    expect(Object.keys(pools)).toEqual(['db-primary'])
    expect(pools['db-primary']).toMatchObject({ connectionTimeoutMillis: 5_000 })
  })
})
