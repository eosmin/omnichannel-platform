import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import {
  CredentialCipher,
  fiscalDocumentPayloadAad,
  fiscalDocumentReceiverAad,
  customerFiscalDataAad,
  fiscalDocumentVoidEventAad,
  fiscalIssuerCredentialsAad
} from '@platform/core/crypto'
import { FiscalBatchFailures } from '@platform/core/domain'
import { PlatformException } from '@platform/core/errors'

import { FiscalAnnexService } from './fiscal-annex.service'
import { FiscalBatchService } from './fiscal-batch.service'
import { FiscalDocumentsService } from './fiscal-documents.service'
import { FiscalEvidenceService } from './fiscal-evidence.service'

// The decorator of the queue comes from a package that is ESM only (the documents and the evidence import it)
jest.mock('@nestjs/bullmq', () => ({ InjectQueue: () => () => undefined }))

// Step 7.3-S18, PR 3-B: every reader of a bound column of the fiscal documents turns "this value cannot be opened" (a value of another row, a
// key that does not fit) into "no value" and NOTHING ELSE. A mistake of the code (here a TypeError out of the cipher, the same road the refusal of
// `openSealed` for a reader with no data takes) must come out, or a reader that forgot its data would pass for a damaged row in silence.
describe('the readers of the sealed values of a fiscal document', () => {
  const ORG = 'org-1'
  const DOC = 'doc-1'
  const bound = (): CredentialCipher =>
    new CredentialCipher(randomBytes(32), undefined, { bindStored: true })
  const logger = { setContext: jest.fn(), error: jest.fn(), warn: jest.fn() }
  const asLogger = logger as unknown as PinoLogger
  // A mistake of the code coming out of the cipher
  const breaking = (cipher: CredentialCipher): void => {
    jest.spyOn(cipher, 'openRotating').mockImplementation(() => {
      throw new TypeError('a mistake of the code')
    })
  }
  const OTHER_ROW = 'doc-2'

  describe('the document service', () => {
    const service = (cipher: CredentialCipher) =>
      Object.assign(Object.create(FiscalDocumentsService.prototype) as object, {
        cipher,
        logger: asLogger
      }) as unknown as {
        tryOpenReceiverRecord(
          sealed: Uint8Array,
          organizationId: string,
          documentId: string,
          quiet?: boolean
        ): Record<string, unknown> | null
        openCredentials(
          sealed: Uint8Array,
          what: string,
          ref: Record<string, string>,
          aad?: string
        ): Record<string, unknown> | null
      }

    it('reads the receiver: the value of another row is no value, a mistake of the code comes out, the right row opens', () => {
      const cipher = bound()
      const mine = cipher.seal({ name: 'A' }, fiscalDocumentReceiverAad(ORG, DOC))
      const theirs = cipher.seal({ name: 'A' }, fiscalDocumentReceiverAad(ORG, OTHER_ROW))
      expect(service(cipher).tryOpenReceiverRecord(mine, ORG, DOC, true)).toEqual({ name: 'A' })
      expect(service(cipher).tryOpenReceiverRecord(theirs, ORG, DOC, true)).toBeNull()
      breaking(cipher)
      expect(() => service(cipher).tryOpenReceiverRecord(mine, ORG, DOC, true)).toThrow(TypeError)
    })

    it('reads the payload and the credentials the same way', () => {
      const cipher = bound()
      const aad = fiscalDocumentPayloadAad(ORG, DOC)
      const mine = cipher.seal({ dte: 1 }, aad)
      const theirs = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, OTHER_ROW))
      const open = (bytes: Uint8Array) =>
        service(cipher).openCredentials(bytes, 'built-payload', { documentId: DOC }, aad)
      expect(open(mine)).toEqual({ dte: 1 })
      expect(open(theirs)).toBeNull()
      breaking(cipher)
      expect(() => open(mine)).toThrow(TypeError)
    })
  })

  describe('the document service, reading the tax data of the customer', () => {
    it('stops the document when the data of another customer row is found, and lets a mistake of the code come out', async () => {
      const cipher = bound()
      const service = Object.assign(Object.create(FiscalDocumentsService.prototype) as object, {
        cipher,
        logger: asLogger
      }) as unknown as {
        customerFiscalReceiver(tx: unknown, storeId: string, customerId: string): Promise<unknown>
      }
      const tx = (bytes: Uint8Array) => ({
        customerFiscalData: {
          findFirst: () => Promise.resolve({ id: 'row-1', dataEncrypted: bytes })
        }
      })
      const mine = cipher.seal({ taxId: 'T' }, customerFiscalDataAad('store-1', 'row-1'))
      const theirs = cipher.seal({ taxId: 'T' }, customerFiscalDataAad('store-1', 'row-2'))
      await expect(
        service.customerFiscalReceiver(tx(mine), 'store-1', 'c1')
      ).resolves.toMatchObject({ taxId: 'T' })
      await expect(
        service.customerFiscalReceiver(tx(theirs), 'store-1', 'c1')
      ).rejects.toBeInstanceOf(PlatformException)
      breaking(cipher)
      await expect(service.customerFiscalReceiver(tx(mine), 'store-1', 'c1')).rejects.toThrow(
        TypeError
      )
    })
  })

  describe('the evidence service', () => {
    const service = (cipher: CredentialCipher) =>
      Object.assign(Object.create(FiscalEvidenceService.prototype) as object, {
        cipher,
        logger: asLogger
      }) as unknown as {
        openedPayload(doc: unknown): Record<string, unknown> | null
        openedVoidEvent(doc: unknown): { content: unknown; signature: string } | null
      }
    const row = (over: Record<string, unknown>) => ({
      id: DOC,
      organizationId: ORG,
      builtPayloadEncrypted: null,
      voidEventEncrypted: null,
      ...over
    })

    it('reads the payload of the document', () => {
      const cipher = bound()
      const mine = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, DOC))
      const theirs = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, OTHER_ROW))
      expect(service(cipher).openedPayload(row({ builtPayloadEncrypted: mine }))).toEqual({
        dte: 1
      })
      expect(service(cipher).openedPayload(row({ builtPayloadEncrypted: theirs }))).toBeNull()
      breaking(cipher)
      expect(() => service(cipher).openedPayload(row({ builtPayloadEncrypted: mine }))).toThrow(
        TypeError
      )
    })

    it('reads the signed event of the void', () => {
      const cipher = bound()
      const value = { event: { a: 1 }, signature: 's' }
      const mine = cipher.seal(value, fiscalDocumentVoidEventAad(ORG, DOC))
      const theirs = cipher.seal(value, fiscalDocumentVoidEventAad(ORG, OTHER_ROW))
      expect(service(cipher).openedVoidEvent(row({ voidEventEncrypted: mine }))).toEqual({
        content: { a: 1 },
        signature: 's'
      })
      expect(service(cipher).openedVoidEvent(row({ voidEventEncrypted: theirs }))).toBeNull()
      breaking(cipher)
      expect(() => service(cipher).openedVoidEvent(row({ voidEventEncrypted: mine }))).toThrow(
        TypeError
      )
    })
  })

  describe('the annex service', () => {
    it('reads the payload of a document: another row gives the empty copy the provider refuses, a mistake of the code comes out', () => {
      const cipher = bound()
      const service = Object.assign(Object.create(FiscalAnnexService.prototype) as object, {
        cipher,
        logger: asLogger
      }) as unknown as {
        opened(organizationId: string, documentId: string, sealed: Uint8Array | null): unknown
      }
      const mine = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, DOC))
      const theirs = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, OTHER_ROW))
      expect(service.opened(ORG, DOC, mine)).toEqual({ dte: 1 })
      expect(service.opened(ORG, DOC, theirs)).toEqual({})
      breaking(cipher)
      expect(() => service.opened(ORG, DOC, mine)).toThrow(TypeError)
    })
  })

  describe('the batch service', () => {
    it('reads the credentials of the issuer for a lot: another organization gives a failure of the lot, a mistake of the code comes out', async () => {
      const cipher = bound()
      const issuer = (aadOrg: string) => ({
        providerId: 'p',
        environment: 'sandbox',
        credentialsEncrypted: cipher.seal({ key: 'k' }, fiscalIssuerCredentialsAad(aadOrg))
      })
      const make = (row: unknown) =>
        Object.assign(Object.create(FiscalBatchService.prototype) as object, {
          cipher,
          logger: asLogger,
          providers: {
            find: () => ({ submitBatch: jest.fn(), consultBatch: jest.fn() })
          },
          jobContext: { inOrganizationOrRequest: (_o: string, work: () => unknown) => work() },
          prisma: { client: { fiscalIssuer: { findUnique: () => Promise.resolve(row) } } }
        }) as unknown as {
          prepare(
            organizationId: string,
            lot: { id: string; sendId: string; documentCount: number },
            contingency: { providerId: string; environment: string }
          ): Promise<{ ok: boolean; failure?: string }>
        }
      const lot = { id: 'lot-1', sendId: 's', documentCount: 1 }
      const contingency = { providerId: 'p', environment: 'sandbox' }

      expect(await make(issuer('org-2')).prepare(ORG, lot, contingency)).toMatchObject({
        ok: false,
        failure: FiscalBatchFailures.CREDENTIALS_UNREADABLE
      })
      breaking(cipher)
      await expect(make(issuer(ORG)).prepare(ORG, lot, contingency)).rejects.toThrow(TypeError)
    })

    it('reads the payload of each document of a lot: another row is a document that cannot be read, a mistake of the code comes out', async () => {
      const cipher = bound()
      const issuerRow = {
        providerId: 'p',
        environment: 'sandbox',
        credentialsEncrypted: cipher.seal({ key: 'k' }, fiscalIssuerCredentialsAad(ORG))
      }
      const make = (payload: Uint8Array) =>
        Object.assign(Object.create(FiscalBatchService.prototype) as object, {
          cipher,
          logger: asLogger,
          providers: { find: () => ({ submitBatch: jest.fn(), consultBatch: jest.fn() }) },
          jobContext: { inOrganizationOrRequest: (_o: string, work: () => unknown) => work() },
          prisma: {
            client: {
              fiscalIssuer: { findUnique: () => Promise.resolve(issuerRow) },
              fiscalDocument: {
                findMany: () =>
                  Promise.resolve([
                    {
                      id: DOC,
                      status: 'queued',
                      documentType: '01',
                      builtPayloadEncrypted: payload,
                      providerData: null
                    }
                  ])
              }
            }
          }
        }) as unknown as {
          prepare(
            organizationId: string,
            lot: { id: string; sendId: string; documentCount: number },
            contingency: { providerId: string; environment: string }
          ): Promise<{ ok: boolean; failure?: string }>
        }
      const lot = { id: 'lot-1', sendId: 's', documentCount: 1 }
      const contingency = { providerId: 'p', environment: 'sandbox' }
      const theirs = cipher.seal({ dte: 1 }, fiscalDocumentPayloadAad(ORG, OTHER_ROW))
      expect(await make(theirs).prepare(ORG, lot, contingency)).toMatchObject({
        ok: false,
        failure: FiscalBatchFailures.DOCUMENT_UNREADABLE
      })
      // The credentials open as they are; the code breaks only when the payload is read
      const real = cipher.openRotating.bind(cipher)
      jest.spyOn(cipher, 'openRotating').mockImplementation((sealed, aad, options) => {
        if (aad?.startsWith('fiscal_document.payload')) throw new TypeError('a mistake of the code')
        return real(sealed, aad, options)
      })
      await expect(make(theirs).prepare(ORG, lot, contingency)).rejects.toThrow(TypeError)
    })
  })
})
