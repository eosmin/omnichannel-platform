import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import {
  CredentialCipher,
  customerFiscalDataAad,
  fiscalDocumentPayloadAad,
  fiscalDocumentReceiverAad,
  fiscalDocumentVoidEventAad,
  isBoundSealed,
  type OpenOptions
} from '@platform/core/crypto'
import { FiscalReseal } from '@platform/core/domain'

import { FiscalResealService, type FiscalResealUnit } from './fiscal-reseal.service'

// The part of the re-seal that no honest database run reaches: a new value that does not open to the same content is never written, a write
// that finds the row changed is a conflict and not a loss, and a run without a previous key reads nothing.
describe('FiscalResealService (what the database run cannot show)', () => {
  const oldKey = randomBytes(32)
  const newKey = randomBytes(32)
  const logger = {
    setContext: () => undefined,
    error: () => undefined,
    warn: () => undefined
  } as unknown as PinoLogger
  const unit: FiscalResealUnit = work => work()
  const audit = { log: jest.fn() }

  function prismaWith(sealed: Uint8Array, updated: number) {
    const updateMany = jest.fn().mockResolvedValue({ count: updated })
    const findMany = jest
      .fn()
      .mockImplementation((args: { where?: { id?: unknown } }) =>
        Promise.resolve(
          args.where?.id === undefined
            ? [{ id: 'row-1', storeId: 'store-1', dataEncrypted: sealed }]
            : []
        )
      )
    const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
    return {
      client: {
        customerFiscalData: { findMany, updateMany },
        fiscalDocument: empty,
        fiscalIssuer: empty,
        fiscalContingency: empty,
        excludedSubjectPurchase: empty
      },
      updateMany,
      findMany
    }
  }

  beforeEach(() => audit.log.mockReset())

  it('writes nothing and counts a failure when the value sealed again does not open to the same content', async () => {
    const sealedOld = new CredentialCipher(oldKey).seal({ taxId: 'T-1' })
    const prisma = prismaWith(new Uint8Array(sealedOld), 1)
    class Faulty extends CredentialCipher {
      override open(
        sealed: Uint8Array,
        aad?: string,
        options?: OpenOptions
      ): Record<string, unknown> {
        const real = super.open(sealed, aad, options)
        return { ...real, taxId: 'changed' }
      }
    }
    const service = new FiscalResealService(
      prisma as never,
      new Faulty(newKey, oldKey),
      audit as never,
      logger
    )

    const report = await service.run('org-1', unit)

    expect(prisma.updateMany).not.toHaveBeenCalled()
    expect(report.resealed).toBe(0)
    expect(report.failed).toEqual({ reseal_mismatch: 1 })
    expect(audit.log).not.toHaveBeenCalled()
  })

  it('counts a conflict, writes no entry and loses nothing when the row changed meanwhile', async () => {
    const sealedOld = new CredentialCipher(oldKey).seal({ taxId: 'T-1' })
    const prisma = prismaWith(new Uint8Array(sealedOld), 0)
    const service = new FiscalResealService(
      prisma as never,
      new CredentialCipher(newKey, oldKey),
      audit as never,
      logger
    )

    const report = await service.run('org-1', unit)

    expect(report).toMatchObject({ resealed: 0, conflicts: 1, failed: {} })
    expect(audit.log).not.toHaveBeenCalled()
    // The swap named the old bytes, so a row that moved is not overwritten
    const calls = prisma.updateMany.mock.calls as [
      { where: { dataEncrypted: Uint8Array; store: unknown } }
    ][]
    const where = calls[0]?.[0].where as { dataEncrypted: Uint8Array; store: unknown }
    expect(Buffer.from(where.dataEncrypted).equals(Buffer.from(sealedOld))).toBe(true)
    expect(where.store).toEqual({ organizationId: 'org-1' })
  })

  it('reads no sealed value to seal again without a previous key (only the masks are looked for)', async () => {
    const prisma = prismaWith(new Uint8Array(), 1)
    const service = new FiscalResealService(
      prisma as never,
      new CredentialCipher(newKey),
      audit as never,
      logger
    )
    const report = await service.run('org-1', unit)
    expect(report.enabled).toBe(false)
    expect(prisma.findMany).not.toHaveBeenCalled()
  })

  it('calculates no mask from a receiver that only the previous key opens, and counts it by code without its content', async () => {
    const sealedOld = new CredentialCipher(oldKey).seal({
      name: 'Ana Receptora',
      taxId: '0614-010101-101-1'
    })
    const queryRaw = jest.fn()
    const documents = {
      // The re-seal reads nothing of the documents; only the step of the masks finds this one
      findMany: jest
        .fn()
        .mockImplementation((args: { where: { receiverMaskedAt?: null } }) =>
          Promise.resolve(
            args.where.receiverMaskedAt === null
              ? [{ id: 'doc-1', receiverEncrypted: new Uint8Array(sealedOld) }]
              : []
          )
        ),
      updateMany: jest.fn()
    }
    const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
    const prisma = {
      client: {
        customerFiscalData: empty,
        fiscalDocument: documents,
        fiscalIssuer: empty,
        fiscalContingency: empty,
        excludedSubjectPurchase: empty,
        $queryRaw: queryRaw
      }
    }
    const errors: unknown[] = []
    const loud = {
      setContext: () => undefined,
      error: (entry: unknown) => errors.push(entry),
      warn: (entry: unknown) => errors.push(entry)
    } as unknown as PinoLogger
    const service = new FiscalResealService(
      prisma as never,
      new CredentialCipher(newKey, oldKey),
      audit as never,
      loud
    )

    const report = await service.run('org-1', unit)

    // The previous key opens it for the re-seal (which found nothing here), never for a mask
    expect(queryRaw).not.toHaveBeenCalled()
    expect(report.masked).toBe(0)
    expect(report.failed).toEqual({})
    expect(report.maskFailed).toEqual({ key_mismatch: 1 })
    expect(JSON.stringify(errors)).not.toMatch(/Receptora|0614/)
  })

  it('does not mask a receiver sealed without the data of its document (format 1): it is counted unreadable and no mask is written', async () => {
    const queryRaw = jest.fn()
    const unbound = new Uint8Array(new CredentialCipher(newKey).seal({ name: 'Ana', taxId: 'T-1' }))
    const documents = {
      findMany: jest
        .fn()
        .mockImplementation((args: { where: { receiverMaskedAt?: null } }) =>
          Promise.resolve(
            args.where.receiverMaskedAt === null
              ? [{ id: 'doc-1', receiverEncrypted: unbound }]
              : []
          )
        ),
      updateMany: jest.fn()
    }
    const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
    const prisma = {
      client: {
        customerFiscalData: empty,
        fiscalDocument: documents,
        fiscalIssuer: empty,
        fiscalContingency: empty,
        excludedSubjectPurchase: empty,
        $queryRaw: queryRaw
      }
    }
    const service = new FiscalResealService(
      prisma as never,
      new CredentialCipher(newKey),
      audit as never,
      logger
    )

    const report = await service.run('org-1', unit)

    expect(queryRaw).not.toHaveBeenCalled()
    expect(report.masked).toBe(0)
    expect(report.maskFailed).toEqual({ key_mismatch: 1 })
  })

  it('masks the healthy receiver behind more unreadable ones than the cap of masks written, and counts each unreadable by code', async () => {
    const stranger = new CredentialCipher(randomBytes(32))
    const lost = new Uint8Array(stranger.seal({ name: 'Nobody', taxId: '0614-010101-101-1' }))
    const healthy = new Uint8Array(
      new CredentialCipher(newKey).seal(
        { name: 'Ana', taxId: '0614-010101-101-1' },
        fiscalDocumentReceiverAad('org-1', 'z-healthy')
      )
    )
    const unreadable = FiscalReseal.MAX_VALUES_PER_KIND + 150
    // Ids in order: the unreadable ones first, the healthy one last (the cursor of the run is the id)
    const all = [
      ...Array.from({ length: unreadable }, (_, i) => ({
        id: `a${String(i).padStart(6, '0')}`,
        receiverEncrypted: lost
      })),
      { id: 'z-healthy', receiverEncrypted: healthy }
    ]
    const queryRaw = jest.fn().mockResolvedValue([{ changed: true }])
    const documents = {
      findMany: jest
        .fn()
        .mockImplementation(
          (args: { where: { receiverMaskedAt?: null; id?: { gt: string } }; take: number }) =>
            Promise.resolve(
              args.where.receiverMaskedAt === null
                ? all
                    .filter(row => args.where.id === undefined || row.id > args.where.id.gt)
                    .slice(0, args.take)
                : []
            )
        ),
      updateMany: jest.fn()
    }
    const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
    const prisma = {
      client: {
        customerFiscalData: empty,
        fiscalDocument: documents,
        fiscalIssuer: empty,
        fiscalContingency: empty,
        excludedSubjectPurchase: empty,
        $queryRaw: queryRaw
      }
    }
    const service = new FiscalResealService(
      prisma as never,
      new CredentialCipher(newKey),
      audit as never,
      logger
    )

    const report = await service.run('org-1', unit)

    expect(report.masked).toBe(1)
    expect(report.maskFailed).toEqual({ key_mismatch: unreadable })
    expect(report.truncated).toBe(false)
    expect(queryRaw).toHaveBeenCalledTimes(1)
  })

  it('stops at the cap of values sealed again, says truncated, and a second run goes on and ends clean', async () => {
    const old = new CredentialCipher(oldKey)
    const cipher = new CredentialCipher(newKey, oldKey)
    const total = FiscalReseal.MAX_VALUES_PER_KIND + 1
    // Rows by id, as the table holds them: the swap of a row changes what the next read returns
    const rows: { id: string; storeId: string; dataEncrypted: Uint8Array }[] = Array.from(
      { length: total },
      (_, i) => ({
        id: `row-${String(i).padStart(6, '0')}`,
        storeId: 'store-1',
        dataEncrypted: new Uint8Array(old.seal({ n: i }))
      })
    )
    const customerFiscalData = {
      findMany: jest.fn().mockImplementation((args: { where: { id?: { gt: string } } }) => {
        const after = args.where.id?.gt
        return Promise.resolve(
          rows.filter(r => after === undefined || r.id > after).slice(0, FiscalReseal.PAGE_SIZE)
        )
      }),
      updateMany: jest
        .fn()
        .mockImplementation(
          (args: { where: { id: string }; data: { dataEncrypted: Uint8Array } }) => {
            const row = rows.find(r => r.id === args.where.id)
            if (row !== undefined) row.dataEncrypted = args.data.dataEncrypted
            return Promise.resolve({ count: 1 })
          }
        )
    }
    const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
    const prisma = {
      client: {
        customerFiscalData,
        fiscalDocument: empty,
        fiscalIssuer: empty,
        fiscalContingency: empty,
        excludedSubjectPurchase: empty
      }
    }
    const service = new FiscalResealService(prisma as never, cipher, audit as never, logger)

    const first = await service.run('org-1', unit)
    expect(first).toMatchObject({
      truncated: true,
      resealed: FiscalReseal.MAX_VALUES_PER_KIND,
      failed: {}
    })

    // The rows already current are skipped and do not count: the second run seals the one left and ends clean
    const second = await service.run('org-1', unit)
    expect(second).toMatchObject({ truncated: false, resealed: 1, failed: {} })
    const third = await service.run('org-1', unit)
    expect(third).toMatchObject({ truncated: false, resealed: 0, conflicts: 0, failed: {} })
    expect(third.current).toBe(total)
  }, 60_000)

  describe('the binding of the fiscal values to their rows (Step 7.3-S18, PR 3)', () => {
    const aad = customerFiscalDataAad('store-1', 'row-1')
    const bound = (key: Buffer, previous?: Buffer) =>
      new CredentialCipher(key, previous, { bindStored: true })
    const written = (prisma: ReturnType<typeof prismaWith>): Uint8Array =>
      (prisma.updateMany.mock.calls[0] as [{ data: { dataEncrypted: Uint8Array } }])[0].data
        .dataEncrypted

    it('with the switch on and no previous key, binds a value stored without its data (the sweep) and writes it in format 2', async () => {
      const prisma = prismaWith(
        new Uint8Array(new CredentialCipher(newKey).seal({ taxId: 'T-1' })),
        1
      )
      const cipher = bound(newKey)
      const service = new FiscalResealService(prisma as never, cipher, audit as never, logger)

      const report = await service.run('org-1', unit)

      expect(report).toMatchObject({ enabled: true, resealed: 1 })
      expect(isBoundSealed(written(prisma))).toBe(true)
      expect(cipher.open(written(prisma), aad)).toEqual({ taxId: 'T-1' })
      // Copied to another row of the store it does not open
      expect(() =>
        cipher.open(written(prisma), customerFiscalDataAad('store-1', 'row-2'))
      ).toThrow()
    })

    it('does not even open a value that is bound already when sweeping without a previous key', async () => {
      const cipher = bound(newKey)
      const prisma = prismaWith(new Uint8Array(cipher.seal({ taxId: 'T-1' }, aad)), 1)
      const open = jest.spyOn(cipher, 'openRotating')
      const service = new FiscalResealService(prisma as never, cipher, audit as never, logger)

      const report = await service.run('org-1', unit)

      expect(open).not.toHaveBeenCalled()
      expect(report).toMatchObject({ resealed: 0, current: 1 })
      expect(prisma.updateMany).not.toHaveBeenCalled()
    })

    it('with the switch off reads nothing without a previous key, and seals bound when it seals again with one (the switch no longer decides the format)', async () => {
      const old = new Uint8Array(new CredentialCipher(oldKey).seal({ taxId: 'T-1' }))
      const off = prismaWith(old, 1)
      const idle = await new FiscalResealService(
        off as never,
        new CredentialCipher(newKey),
        audit as never,
        logger
      ).run('org-1', unit)
      expect(idle.enabled).toBe(false)
      expect(off.findMany).not.toHaveBeenCalled()

      const prisma = prismaWith(old, 1)
      await new FiscalResealService(
        prisma as never,
        new CredentialCipher(newKey, oldKey),
        audit as never,
        logger
      ).run('org-1', unit)
      expect(prisma.updateMany).toHaveBeenCalledTimes(1)
      expect(isBoundSealed(written(prisma))).toBe(true)
    })

    it('with the switch on, a rotation seals what the previous key held in format 2, and a value of the current key in format 1 is not current', async () => {
      const prisma = prismaWith(
        new Uint8Array(new CredentialCipher(oldKey).seal({ taxId: 'T-1' })),
        1
      )
      const cipher = bound(newKey, oldKey)
      await new FiscalResealService(prisma as never, cipher, audit as never, logger).run(
        'org-1',
        unit
      )
      expect(isBoundSealed(written(prisma))).toBe(true)
      expect(cipher.open(written(prisma), aad)).toEqual({ taxId: 'T-1' })

      const v1 = prismaWith(new Uint8Array(new CredentialCipher(newKey).seal({ taxId: 'T-2' })), 1)
      const report = await new FiscalResealService(
        v1 as never,
        bound(newKey, oldKey),
        audit as never,
        logger
      ).run('org-1', unit)
      expect(report.resealed).toBe(1)
      expect(isBoundSealed(written(v1))).toBe(true)
    })
  })
  // The receiver and the payload of a document are two columns with two purposes, and the signed event of a void a third: every swap goes
  // through the function of the migration, which this spec reads from the arguments of the call
  describe('the binding of the values of a fiscal document (Step 7.3-S18, PR 3-B)', () => {
    const receiverAad = fiscalDocumentReceiverAad('org-1', 'doc-1')
    const payloadAad = fiscalDocumentPayloadAad('org-1', 'doc-1')
    const eventAad = fiscalDocumentVoidEventAad('org-1', 'doc-1')
    const bound = (key: Buffer, previous?: Buffer) =>
      new CredentialCipher(key, previous, { bindStored: true })

    function prismaWithDocument(row: {
      receiver: Uint8Array
      payload?: Uint8Array | null
      voidEvent?: Uint8Array | null
    }) {
      const queryRaw = jest.fn().mockResolvedValue([{ changed: true }])
      const findMany = jest.fn().mockImplementation((args: { where?: Record<string, unknown> }) => {
        const where = args.where ?? {}
        if ('receiverMaskedAt' in where) return Promise.resolve([])
        if ('voidEventEncrypted' in where) {
          return Promise.resolve(
            row.voidEvent == null ? [] : [{ id: 'doc-1', voidEventEncrypted: row.voidEvent }]
          )
        }
        return Promise.resolve([
          {
            id: 'doc-1',
            receiverEncrypted: row.receiver,
            builtPayloadEncrypted: row.payload ?? null
          }
        ])
      })
      const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
      return {
        client: {
          customerFiscalData: empty,
          fiscalDocument: { findMany },
          fiscalIssuer: empty,
          fiscalContingency: empty,
          excludedSubjectPurchase: empty,
          $queryRaw: queryRaw
        },
        queryRaw
      }
    }

    // The values of the call of the function of the migration: (strings, org, id, old, new, old payload, new payload)
    const call = (prisma: { queryRaw: jest.Mock }, index: number) =>
      prisma.queryRaw.mock.calls[index] as [TemplateStringsArray, ...Uint8Array[]]

    it('seals the receiver AND the payload of a document that has none bound, each with its own data (the sweep)', async () => {
      const plain = new CredentialCipher(newKey)
      const prisma = prismaWithDocument({
        receiver: new Uint8Array(plain.seal({ name: 'A' })),
        payload: new Uint8Array(plain.seal({ dte: 1 }))
      })
      const cipher = bound(newKey)

      const report = await new FiscalResealService(
        prisma as never,
        cipher,
        audit as never,
        logger
      ).run('org-1', unit)

      expect(report).toMatchObject({ enabled: true, resealed: 1 })
      const [, , , , nextReceiver, , nextPayload] = call(prisma, 0)
      expect(isBoundSealed(nextReceiver as Uint8Array)).toBe(true)
      expect(isBoundSealed(nextPayload as Uint8Array)).toBe(true)
      expect(cipher.open(nextReceiver as Uint8Array, receiverAad)).toEqual({ name: 'A' })
      expect(cipher.open(nextPayload as Uint8Array, payloadAad)).toEqual({ dte: 1 })
      // One purpose per column: the receiver does not open as a payload, nor the payload as a receiver, nor in another document
      expect(() => cipher.open(nextReceiver as Uint8Array, payloadAad)).toThrow()
      expect(() => cipher.open(nextPayload as Uint8Array, receiverAad)).toThrow()
      expect(() =>
        cipher.open(nextReceiver as Uint8Array, fiscalDocumentReceiverAad('org-1', 'doc-2'))
      ).toThrow()
      expect(() =>
        cipher.open(nextReceiver as Uint8Array, fiscalDocumentReceiverAad('org-2', 'doc-1'))
      ).toThrow()
    })

    it('does not call a document current while only one of its two values is bound', async () => {
      const cipher = bound(newKey)
      const prisma = prismaWithDocument({
        receiver: new Uint8Array(cipher.seal({ name: 'A' }, receiverAad)),
        payload: new Uint8Array(new CredentialCipher(newKey).seal({ dte: 1 }))
      })

      const report = await new FiscalResealService(
        prisma as never,
        cipher,
        audit as never,
        logger
      ).run('org-1', unit)

      expect(report).toMatchObject({ resealed: 1, current: 0 })
      const [, , , , nextReceiver, , nextPayload] = call(prisma, 0)
      expect(cipher.open(nextReceiver as Uint8Array, receiverAad)).toEqual({ name: 'A' })
      expect(cipher.open(nextPayload as Uint8Array, payloadAad)).toEqual({ dte: 1 })
    })

    it('opens nothing of a document whose two values are bound already (the sweep without a previous key)', async () => {
      const cipher = bound(newKey)
      const prisma = prismaWithDocument({
        receiver: new Uint8Array(cipher.seal({ name: 'A' }, receiverAad)),
        payload: new Uint8Array(cipher.seal({ dte: 1 }, payloadAad))
      })
      const open = jest.spyOn(cipher, 'openRotating')

      const report = await new FiscalResealService(
        prisma as never,
        cipher,
        audit as never,
        logger
      ).run('org-1', unit)

      expect(open).not.toHaveBeenCalled()
      expect(report).toMatchObject({ resealed: 0, current: 1 })
      expect(prisma.queryRaw).not.toHaveBeenCalled()
    })

    it('a value of another document does not pass for this one: it is counted as a failure and nothing is written', async () => {
      const cipher = bound(newKey)
      const prisma = prismaWithDocument({
        receiver: new Uint8Array(
          cipher.seal({ name: 'A' }, fiscalDocumentReceiverAad('org-1', 'doc-2'))
        ),
        payload: null
      })

      const report = await new FiscalResealService(
        prisma as never,
        new CredentialCipher(newKey, oldKey, { bindStored: true }),
        audit as never,
        logger
      ).run('org-1', unit)

      expect(report.resealed).toBe(0)
      expect(Object.values(report.failed).reduce((a, b) => a + b, 0)).toBe(1)
      expect(prisma.queryRaw).not.toHaveBeenCalled()
    })

    it('binds the signed event of a void to its document, and with the switch off binds it all the same', async () => {
      const plain = new CredentialCipher(newKey)
      const on = prismaWithDocument({
        receiver: new Uint8Array(bound(newKey).seal({ name: 'A' }, receiverAad)),
        payload: null,
        voidEvent: new Uint8Array(plain.seal({ event: { a: 1 }, signature: 's' }))
      })
      const cipher = bound(newKey)
      await new FiscalResealService(on as never, cipher, audit as never, logger).run('org-1', unit)
      const [, , , , nextEvent] = call(on, 0)
      expect(isBoundSealed(nextEvent as Uint8Array)).toBe(true)
      expect(cipher.open(nextEvent as Uint8Array, eventAad)).toEqual({
        event: { a: 1 },
        signature: 's'
      })
      expect(() =>
        cipher.open(nextEvent as Uint8Array, fiscalDocumentReceiverAad('org-1', 'doc-1'))
      ).toThrow()

      const off = prismaWithDocument({
        receiver: new Uint8Array(new CredentialCipher(oldKey).seal({ name: 'A' })),
        payload: null,
        voidEvent: new Uint8Array(new CredentialCipher(oldKey).seal({ event: {}, signature: 's' }))
      })
      await new FiscalResealService(
        off as never,
        new CredentialCipher(newKey, oldKey),
        audit as never,
        logger
      ).run('org-1', unit)
      for (let i = 0; i < off.queryRaw.mock.calls.length; i += 1) {
        const [, , , , next] = call(off, i)
        expect(isBoundSealed(next as Uint8Array)).toBe(true)
      }
      expect(off.queryRaw).toHaveBeenCalledTimes(2)
    })
  })
})
