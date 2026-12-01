import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import {
  CredentialCipher,
  excludedSubjectSellerAad,
  fiscalContingencyResponsibleAad,
  fiscalDocumentPayloadAad,
  isBoundSealed
} from '@platform/core/crypto'
import { FiscalContingencyFailures, FiscalContingencyStatus } from '@platform/core/domain'

import { FiscalAnnexService } from './fiscal-annex.service'
import { FiscalContingencyService } from './fiscal-contingency.service'
import { FiscalDocumentsService } from './fiscal-documents.service'
import { FiscalResealService, type FiscalResealUnit } from './fiscal-reseal.service'

// The seller of a purchase from an excluded subject and the responsible of a contingency are bound to their row and organization (Step
// 7.3-S18, PR 3-C). Every writer seals with the data when the switch is on, every reader opens with it, and the sweep binds what was stored
// before. Each case below fails when its guard is removed (the mutants are listed in the pull request).
describe('the binding of the seller of a purchase and of the responsible of a contingency (S18 PR 3-C)', () => {
  const key = randomBytes(32)
  const seller = { documentNumber: '06141234-5', name: 'A Seller' }
  const responsible = { name: 'A Person', idType: '36', idNumber: '0614-123456-123-4' }
  const bound = new CredentialCipher(key, undefined, { bindStored: true })
  const plain = new CredentialCipher(key)
  const logError = jest.fn()
  const logger = {
    setContext: () => undefined,
    error: logError,
    warn: () => undefined
  } as unknown as PinoLogger
  const sellerAad = excludedSubjectSellerAad('org-1', 'purchase-1')
  const responsibleAad = fiscalContingencyResponsibleAad('org-1', 'contingency-1')

  beforeEach(() => logError.mockReset())

  describe('the readers of the seller', () => {
    const annex = (cipher: CredentialCipher) =>
      Object.assign(Object.create(FiscalAnnexService.prototype), { cipher, logger }) as unknown as {
        openedSeller: (
          organizationId: string,
          purchaseId: string,
          sealed: Uint8Array
        ) => { documentNumber: string; name: string } | null
      }
    const documents = (cipher: CredentialCipher) =>
      Object.assign(Object.create(FiscalDocumentsService.prototype), {
        cipher,
        logger
      }) as unknown as {
        openedPurchaseSeller: (
          organizationId: string,
          purchaseId: string,
          sealed: Uint8Array
        ) => { documentNumber: string; name: string }
      }

    it('the annex opens a seller bound to its row and refuses one moved to another purchase or organization', () => {
      const value = new Uint8Array(bound.seal(seller, sellerAad))
      expect(annex(bound).openedSeller('org-1', 'purchase-1', value)).toEqual(seller)
      expect(annex(bound).openedSeller('org-1', 'purchase-2', value)).toBeNull()
      expect(annex(bound).openedSeller('org-2', 'purchase-1', value)).toBeNull()
    })

    it('the issue of an invoice opens a seller bound to its row and refuses one moved to another', () => {
      const value = new Uint8Array(bound.seal(seller, sellerAad))
      expect(documents(bound).openedPurchaseSeller('org-1', 'purchase-1', value)).toEqual(seller)
      expect(() => documents(bound).openedPurchaseSeller('org-1', 'purchase-2', value)).toThrow()
      expect(() => documents(bound).openedPurchaseSeller('org-2', 'purchase-1', value)).toThrow()
    })

    it('both readers refuse a seller stored without the data: the column holds none any more (PR 4)', () => {
      const value = new Uint8Array(plain.seal(seller))
      expect(isBoundSealed(value)).toBe(false)
      expect(annex(bound).openedSeller('org-1', 'purchase-1', value)).toBeNull()
      expect(() => documents(bound).openedPurchaseSeller('org-1', 'purchase-1', value)).toThrow()
    })

    it('a seller bound to the column of the responsible is not a seller (the purpose is part of the data)', () => {
      const value = new Uint8Array(
        bound.seal(seller, fiscalContingencyResponsibleAad('org-1', 'purchase-1'))
      )
      expect(annex(bound).openedSeller('org-1', 'purchase-1', value)).toBeNull()
    })
  })

  describe('the sweep and the re-seal', () => {
    const unit: FiscalResealUnit = work => work()
    const audit = { log: jest.fn() }

    function prismaWith(table: 'excludedSubjectPurchase' | 'fiscalContingency', row: object) {
      let served = false
      const findMany = jest.fn().mockImplementation(() => {
        if (served) return Promise.resolve([])
        served = true
        return Promise.resolve([row])
      })
      const empty = { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() }
      const queryRaw = jest.fn().mockResolvedValue([{ changed: true }])
      return {
        client: {
          customerFiscalData: empty,
          fiscalDocument: empty,
          fiscalIssuer: empty,
          fiscalContingency: empty,
          excludedSubjectPurchase: empty,
          [table]: { findMany, updateMany: jest.fn() },
          $queryRaw: queryRaw
        },
        queryRaw
      }
    }
    // The tagged template of the swap: [strings, organizationId, rowId, old, next]
    const swapped = (prisma: ReturnType<typeof prismaWith>): Uint8Array => {
      const call = prisma.queryRaw.mock.calls[0] as unknown[]
      return new Uint8Array(call[4] as Buffer)
    }

    it('binds a seller stored without the data, to its purchase and organization', async () => {
      const prisma = prismaWith('excludedSubjectPurchase', {
        id: 'purchase-1',
        sellerEncrypted: new Uint8Array(plain.seal(seller))
      })
      const report = await new FiscalResealService(
        prisma as never,
        bound,
        audit as never,
        logger
      ).run('org-1', unit)

      expect(report).toMatchObject({ enabled: true, resealed: 1 })
      const next = swapped(prisma)
      expect(isBoundSealed(next)).toBe(true)
      expect(bound.open(next, sellerAad)).toEqual(seller)
      expect(() => bound.open(next, excludedSubjectSellerAad('org-1', 'purchase-2'))).toThrow()
      expect(() => bound.open(next, excludedSubjectSellerAad('org-2', 'purchase-1'))).toThrow()
    })

    it('binds the responsible of a contingency, and a seller bound to the contingency row does not open there', async () => {
      const prisma = prismaWith('fiscalContingency', {
        id: 'contingency-1',
        responsibleEncrypted: new Uint8Array(plain.seal(responsible))
      })
      await new FiscalResealService(prisma as never, bound, audit as never, logger).run(
        'org-1',
        unit
      )
      const next = swapped(prisma)
      expect(bound.open(next, responsibleAad)).toEqual(responsible)
      expect(() => bound.open(next, excludedSubjectSellerAad('org-1', 'contingency-1'))).toThrow()
    })

    it('does not touch a seller that is bound already, and does not even open it', async () => {
      const spy = jest.spyOn(bound, 'openRotating')
      const prisma = prismaWith('excludedSubjectPurchase', {
        id: 'purchase-1',
        sellerEncrypted: new Uint8Array(bound.seal(seller, sellerAad))
      })
      const report = await new FiscalResealService(
        prisma as never,
        bound,
        audit as never,
        logger
      ).run('org-1', unit)
      expect(spy).not.toHaveBeenCalled()
      expect(report).toMatchObject({ resealed: 0, current: 1 })
      expect(prisma.queryRaw).not.toHaveBeenCalled()
      spy.mockRestore()
    })

    it('does not sweep the two columns with the switch off and no previous key', async () => {
      const prisma = prismaWith('excludedSubjectPurchase', {
        id: 'purchase-1',
        sellerEncrypted: new Uint8Array(plain.seal(seller))
      })
      const report = await new FiscalResealService(
        prisma as never,
        plain,
        audit as never,
        logger
      ).run('org-1', unit)
      expect(report.enabled).toBe(false)
      expect(prisma.queryRaw).not.toHaveBeenCalled()
    })
  })

  describe('the writer of the responsible and the reader of the report', () => {
    function service(cipher: CredentialCipher) {
      const updated: { data: { responsibleEncrypted?: Uint8Array } }[] = []
      const tx = {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([
            { id: 'contingency-1', provider_id: 'p', started_at: new Date(0), restored_at: null }
          ]),
        fiscalDocument: { count: jest.fn().mockResolvedValue(0) },
        fiscalContingency: {
          update: jest.fn().mockImplementation((args: (typeof updated)[number]) => {
            updated.push(args)
            return Promise.resolve({ id: 'contingency-1' })
          })
        }
      }
      const instance = Object.assign(Object.create(FiscalContingencyService.prototype), {
        cipher,
        logger,
        audit: { log: jest.fn() },
        providers: { find: () => undefined },
        inTx: (_org: string, work: (t: unknown) => Promise<unknown>) => work(tx),
        stopProbe: jest.fn(),
        tryEnqueueReport: jest.fn(),
        view: jest.fn().mockResolvedValue({})
      }) as FiscalContingencyService
      return { instance, updated }
    }
    const actor = { userId: 'u', storeId: 's', ipAddress: null, userAgent: null }

    it('with the switch on, ending a contingency seals the responsible against its row (format 2)', async () => {
      const { instance, updated } = service(bound)
      await instance.end('org-1', { responsible }, actor as never)
      const written = new Uint8Array(updated[0]?.data.responsibleEncrypted ?? [])
      expect(isBoundSealed(written)).toBe(true)
      expect(bound.open(written, responsibleAad)).toEqual(responsible)
      expect(() => bound.open(written, fiscalContingencyResponsibleAad('org-1', 'other'))).toThrow()
    })

    it('with the switch off it still seals the responsible against its row (format 2): the switch no longer decides it', async () => {
      const { instance, updated } = service(plain)
      await instance.end('org-1', { responsible }, actor as never)
      expect(isBoundSealed(new Uint8Array(updated[0]?.data.responsibleEncrypted ?? []))).toBe(true)
    })

    function reporting(stored: Uint8Array) {
      const manifest = { contingencyMode: { maxDocumentsPerEvent: 10 } }
      const markFailed = jest.fn().mockResolvedValue(undefined)
      const reportContingency = jest.fn().mockResolvedValue({ outcome: 'ACCEPTED' })
      const row = {
        id: 'contingency-1',
        organizationId: 'org-1',
        status: FiscalContingencyStatus.CLOSED,
        providerId: 'p',
        environment: 'TEST',
        responsibleEncrypted: stored,
        reportAttempts: 0,
        startedAt: new Date(0),
        endedAt: new Date(1000),
        eventCode: 'e',
        reason: 'r',
        motive: null
      }
      const instance = Object.assign(Object.create(FiscalContingencyService.prototype), {
        cipher: bound,
        logger,
        providers: { find: () => ({ manifest, reportContingency }) },
        unit: (_org: string, work: () => Promise<unknown>) => work(),
        markFailed,
        warnReportDeadline: jest.fn().mockResolvedValue(undefined),
        issuerInput: () => ({}),
        prisma: {
          client: {
            fiscalContingency: {
              findFirst: jest.fn().mockResolvedValue(row),
              updateMany: jest.fn().mockResolvedValue({ count: 1 })
            },
            fiscalIssuer: {
              findUnique: jest.fn().mockResolvedValue({
                providerId: 'p',
                environment: 'TEST',
                credentialsEncrypted: null
              })
            },
            fiscalDocument: {
              findMany: jest.fn().mockResolvedValue([
                {
                  id: 'd1',
                  documentType: 'x',
                  providerData: null,
                  builtPayloadEncrypted: new Uint8Array(
                    bound.seal({ a: 1 }, fiscalDocumentPayloadAad('org-1', 'd1'))
                  )
                }
              ])
            }
          }
        }
      }) as unknown as FiscalContingencyService
      return { instance, markFailed, reportContingency }
    }

    it('the report refuses a responsible bound to another contingency, and reads one bound to its own', async () => {
      const foreign = reporting(
        new Uint8Array(bound.seal(responsible, fiscalContingencyResponsibleAad('org-1', 'other')))
      )
      await foreign.instance.report('org-1', 'contingency-1').catch(() => undefined)
      expect(foreign.markFailed).toHaveBeenCalledWith(
        'org-1',
        'contingency-1',
        FiscalContingencyFailures.RESPONSIBLE_UNREADABLE,
        true
      )

      const own = reporting(new Uint8Array(bound.seal(responsible, responsibleAad)))
      await own.instance.report('org-1', 'contingency-1').catch(() => undefined)
      expect(own.markFailed).not.toHaveBeenCalledWith(
        'org-1',
        'contingency-1',
        FiscalContingencyFailures.RESPONSIBLE_UNREADABLE,
        true
      )
      expect(own.reportContingency).toHaveBeenCalled()
    })
  })
})
