import { randomBytes, randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'

import { AuditService } from '@platform/core/audit-module'
import { CredentialCipher, isBoundSealed } from '@platform/core/crypto'
import { JobContext } from '@platform/core/database'
import type { OwnerClient } from '@platform/core/database-testing'
import { JobNames } from '@platform/core/queues'
import { FiscalResealService } from '@platform/fiscal/runtime'

import { CredentialsResealService } from '../../apps/worker/src/credentials/credentials-reseal.service'
import { CredentialsResealer } from '../../apps/worker/src/credentials/credentials-resealer.service'
import { FiscalResealer } from '../../apps/worker/src/finance/fiscal-resealer.service'
import { HeavyProcessingProcessor } from '../../apps/worker/src/processors/heavy-processing.processor'
import { CredentialsResealScheduler } from '../../apps/worker/src/schedulers/credentials-reseal.scheduler'
import { SealedBindingScheduler } from '../../apps/worker/src/schedulers/sealed-binding.scheduler'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { withoutBoundCheck } from '../helpers/sealed-fixture'
import { createGuardedWorkerPrisma, onWorkerDatabase } from '../helpers/worker-db'

type ProcessorJob = Parameters<HeavyProcessingProcessor['process']>[0]
interface Queued {
  name: string
  data: { organizationId: string }
}

// The nightly jobs of the sealed values, from what the schedulers queue to what the processor does with it, against the real database as the
// role of the worker. Organization A has NO books (the nightly check of the books, which seals the fiscal values, never visits it); B has them.
describe('The nightly jobs of the sealed values and the fiscal columns', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  const current = randomBytes(32)
  const previous = randomBytes(32)
  const logger = {
    setContext: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined
  } as unknown as PinoLogger

  const COLUMNS = [
    { table: 'customer_fiscal_data', column: 'data_encrypted', nullable: false },
    { table: 'fiscal_issuers', column: 'credentials_encrypted', nullable: true }
  ] as const

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], onWorkerDatabase())
    ctx = await seedTestContext(owner, app, prefix)
    await owner.financeSettings.create({
      data: {
        organizationId: ctx.orgB.id,
        countryCode: 'SV',
        accountingStartDate: new Date('2026-01-01')
      }
    })
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const unchecked = (work: () => Promise<void>): Promise<void> =>
    withoutBoundCheck(owner, COLUMNS[0], () => withoutBoundCheck(owner, COLUMNS[1], work))

  const plain = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes)

  async function plant(organizationId: string, storeId: string, sealer: CredentialCipher) {
    const customer = await owner.customer.create({ data: { storeId, name: 'sweep' } })
    const data = randomUUID()
    await owner.customerFiscalData.create({
      data: {
        id: data,
        storeId,
        customerId: customer.id,
        dataEncrypted: plain(sealer.seal({ taxId: 'x' }))
      }
    })
    await owner.fiscalIssuer.create({
      data: {
        organizationId,
        providerId: 'simulator',
        legalName: 'sweep-issuer',
        taxId: 'SWEEP-TAX',
        address: { line1: 'x' },
        environment: 'sandbox',
        credentialsEncrypted: plain(sealer.seal({ signingKey: 'x' }))
      }
    })
    return async (): Promise<Buffer[]> => {
      const [row, issuer] = await Promise.all([
        owner.customerFiscalData.findUniqueOrThrow({ where: { id: data } }),
        owner.fiscalIssuer.findUniqueOrThrow({ where: { organizationId } })
      ])
      return [row.dataEncrypted, issuer.credentialsEncrypted].map(value =>
        Buffer.from(value ?? new Uint8Array())
      )
    }
  }

  const remove = async (): Promise<void> => {
    const stores = [ctx.storeA.id, ctx.storeB.id]
    await owner.customerFiscalData.deleteMany({ where: { storeId: { in: stores } } })
    await owner.fiscalIssuer.deleteMany({
      where: { organizationId: { in: [ctx.orgA.id, ctx.orgB.id] } }
    })
  }

  // One night: what the two schedulers queue for the two organizations, each job through the processor
  async function night(cipher: CredentialCipher, switchOn: boolean) {
    const prisma = createGuardedWorkerPrisma()
    const jobContext = new JobContext(prisma)
    const audit = app.get(AuditService)
    const fiscal = new FiscalResealService(prisma, cipher, audit, logger)
    const swept = jest.spyOn(fiscal, 'run')
    const credentials = new CredentialsResealer(
      new CredentialsResealService(prisma, cipher, audit, logger, switchOn),
      jobContext,
      logger
    )
    const queued: Queued[] = []
    const queue = {
      addBulk: (jobs: Queued[]) => {
        queued.push(...jobs)
        return Promise.resolve()
      }
    } as never
    const now = new Date()
    await new CredentialsResealScheduler(
      {} as never,
      queue,
      prisma,
      credentials,
      logger
    ).enqueueAll(now)
    await new SealedBindingScheduler({} as never, queue, prisma, logger, switchOn).enqueueAll(now)

    // Only the two resealers are real: the nightly jobs of the sealed values hand their organization to nothing else
    const parts: unknown[] = Array.from({ length: 27 }, () => ({}))
    parts[0] = {
      run: (_queue: string, job: ProcessorJob, work: (job: ProcessorJob) => Promise<void>) =>
        work(job)
    }
    parts[20] = new FiscalResealer(fiscal, prisma, jobContext, logger)
    parts[24] = credentials
    const processor = new (
      HeavyProcessingProcessor as unknown as new (...args: unknown[]) => HeavyProcessingProcessor
    )(...parts)

    const ours = queued.filter(job => [ctx.orgA.id, ctx.orgB.id].includes(job.data.organizationId))
    for (const job of ours) {
      await processor.process({
        ...job,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)
    }
    await audit.drain()
    return {
      names: new Set(ours.map(job => job.name)),
      sweptOf: (organizationId: string) =>
        swept.mock.calls.filter(([id]) => id === organizationId).length
    }
  }

  it('binds the fiscal values of the organization with no books, once, and leaves the one with books to the check of the books', async () => {
    const cipher = new CredentialCipher(current, undefined, { bindStored: true })
    await unchecked(async () => {
      try {
        const unbound = new CredentialCipher(current)
        const a = await plant(ctx.orgA.id, ctx.storeA.id, unbound)
        const b = await plant(ctx.orgB.id, ctx.storeB.id, unbound)
        const beforeB = await b()

        const first = await night(cipher, true)

        expect([...first.names]).toEqual([JobNames.BIND_SEALED_VALUES])
        expect((await a()).map(value => isBoundSealed(value))).toEqual([true, true])
        expect(first.sweptOf(ctx.orgA.id)).toBe(1)
        expect(first.sweptOf(ctx.orgB.id)).toBe(0)
        expect(await b()).toEqual(beforeB)

        const after = await a()
        await night(cipher, true)
        expect(await a()).toEqual(after)
      } finally {
        await remove()
      }
    })
  })

  it.each([true, false])(
    'seals them again with the current key during a rotation, once a night (switch %s)',
    async switchOn => {
      const rotating = new CredentialCipher(current, previous, { bindStored: switchOn })
      const old = new CredentialCipher(previous, undefined, { bindStored: switchOn })
      await unchecked(async () => {
        try {
          const a = await plant(ctx.orgA.id, ctx.storeA.id, old)
          const b = await plant(ctx.orgB.id, ctx.storeB.id, old)
          const before = await a()
          const beforeB = await b()

          const result = await night(rotating, switchOn)

          expect(result.names).toContain(JobNames.RESEAL_CREDENTIALS)
          expect(result.sweptOf(ctx.orgA.id)).toBe(1)
          expect(result.sweptOf(ctx.orgB.id)).toBe(0)
          expect(await b()).toEqual(beforeB)
          expect(await a()).not.toEqual(before)
          const after = await a()
          await night(rotating, switchOn)
          expect(await a()).toEqual(after)
        } finally {
          await remove()
        }
      })
    }
  )

  // The job of the binding is not asked again for a value it cannot bind; the one of a rotation rejects, as its credentials do
  it('says that a value no key opens is left, rejecting the re-seal of a rotation and not the binding', async () => {
    await unchecked(async () => {
      try {
        const stranger = new CredentialCipher(randomBytes(32))
        const a = await plant(ctx.orgA.id, ctx.storeA.id, stranger)
        const before = await a()
        const errors = jest.spyOn(logger, 'error')

        await night(new CredentialCipher(current, undefined, { bindStored: true }), true)

        expect(errors.mock.calls.map(call => call[1])).toContain(
          'fiscal values are still not bound to their rows (see the counts by code)'
        )
        errors.mockRestore()
        await expect(
          night(new CredentialCipher(current, previous, { bindStored: true }), true)
        ).rejects.toThrow('fiscal values were not sealed again')
        expect(await a()).toEqual(before)
      } finally {
        await remove()
      }
    })
  })

  it('logs a binding that stopped at its cap, and rejects one the database failed', async () => {
    const prisma = createGuardedWorkerPrisma()
    const report = { enabled: true, failed: {}, maskFailed: {}, masked: 0, truncated: true }
    const run = jest.fn().mockResolvedValueOnce(report).mockRejectedValueOnce(new Error('db'))
    const resealer = new FiscalResealer(
      { run } as unknown as FiscalResealService,
      prisma,
      new JobContext(prisma),
      logger
    )
    const errors = jest.spyOn(logger, 'error')

    await resealer.bindWithoutBooks(ctx.orgA.id)
    expect(errors).toHaveBeenCalledTimes(1)
    errors.mockRestore()

    await expect(resealer.bindWithoutBooks(ctx.orgA.id)).rejects.toThrow('db')
  })

  // A value the database refused to write is not a damaged value: the job is asked again, so a systemic refusal is not a finished job
  it('rejects a binding that could write nothing, and only logs one that wrote the rest', async () => {
    const prisma = createGuardedWorkerPrisma()
    const refusedAll = {
      enabled: true,
      resealed: 0,
      failed: { write_failed: 2 },
      maskFailed: {},
      masked: 0,
      truncated: false
    }
    const run = jest
      .fn()
      .mockResolvedValueOnce({ ...refusedAll, resealed: 3, failed: { write_failed: 1 } })
      .mockResolvedValueOnce(refusedAll)
    const resealer = new FiscalResealer(
      { run } as unknown as FiscalResealService,
      prisma,
      new JobContext(prisma),
      logger
    )

    const errors = jest.spyOn(logger, 'error')

    await expect(resealer.bindWithoutBooks(ctx.orgA.id)).resolves.toBeUndefined()
    expect(errors).toHaveBeenCalledTimes(1)
    errors.mockRestore()
    await expect(resealer.bindWithoutBooks(ctx.orgA.id)).rejects.toThrow(
      '2 fiscal values could not be written'
    )
  })

  it('queues and writes nothing with the switch off and no previous key', async () => {
    await unchecked(async () => {
      try {
        const a = await plant(ctx.orgA.id, ctx.storeA.id, new CredentialCipher(current))
        const before = await a()

        const result = await night(new CredentialCipher(current), false)

        expect(result.names.size).toBe(0)
        expect(await a()).toEqual(before)
      } finally {
        await remove()
      }
    })
  })
})
