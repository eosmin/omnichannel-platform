import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'

import type { INestApplication } from '@nestjs/common'
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import type { PinoLogger } from 'nestjs-pino'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { Permissions } from '@platform/core/auth'
import {
  ComplianceConfig,
  DsrFailureCodes,
  openDsrExportPassword,
  SELLER_INDEX_KEY,
  type SellerIndexKey,
  sellerDocumentHash
} from '@platform/core/compliance'
import { CredentialCipher, excludedSubjectSellerAad } from '@platform/core/crypto'
import { JobContext } from '@platform/core/database'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import {
  DAY_MS,
  DsrStatus,
  DsrType,
  FiscalEnvironment,
  FiscalEvidenceKind,
  FiscalIssueOn,
  MediaStatus
} from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import { MediaPurpose, StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'
import { FiscalDocumentsService } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { DsrSellerExportRunner } from '../../apps/worker/src/compliance/dsr-seller-export.runner'
import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { emailsOf } from '../helpers/email'
import { api } from '../helpers/http'
import { createGuardedWorkerPrisma } from '../helpers/worker-db'

const OK = 200
const CREATED = 201
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409
const DOCUMENT_TYPE = '13'
const NAME = 'Maria Vendedora Perez'
const SECRET = 'not-a-real-signing-key-1234567890'
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const ISSUE = {
  address: { department: '06', municipality: '14', complement: 'Calle Privada 77' },
  email: 'vendedora@example.com',
  paymentMethod: 'CASH'
}

// DSR-seller PR 2b: the export of the data of a seller of purchases from an excluded subject, as the guarded role of the worker against the REAL
// database. What is proved: the file holds the seller's purchases, concepts, invoices and the files of those invoices from EVERY store of the
// organization and nothing of another organization with the same document; the request stays open (the closing is a second person's decision);
// no mail is queued; an index still being made or a file still being scanned makes the export wait and, after the last try, return to review; the
// file goes with a rejection or with its date; the reviewer's link carries the password once, is audited without it, and is refused to anyone
// outside the organization.
describe('The export of the data of a seller of purchases from an excluded subject', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let indexKey: SellerIndexKey
  let cipher: CredentialCipher
  let documents: FiscalDocumentsService
  let runner: DsrSellerExportRunner
  const objects = new Map<string, Buffer>()
  const deleted: string[] = []
  let puts = 0
  let failDelete = false
  const failKeys = new Set<string>()
  // The bucket is a fake held in memory: the worker and the api (the link of the reviewer) read the same one
  const storage = {
    put: (key: string, body: Buffer) => {
      objects.set(key, body)
      return Promise.resolve()
    },
    downloadUrl: (input: { key: string }) =>
      Promise.resolve(`https://bucket.test/${input.key}?signature=x`),
    putStream: async (key: string, body: Readable) => {
      puts += 1
      const chunks: Buffer[] = []
      for await (const chunk of body) chunks.push(chunk as Buffer)
      objects.set(key, Buffer.concat(chunks))
    },
    stream: (key: string) => {
      const object = objects.get(key)
      return Promise.resolve(object === undefined ? null : Readable.from([object]))
    },
    head: (key: string) => {
      const object = objects.get(key)
      return Promise.resolve(object === undefined ? null : { contentLength: object.length })
    },
    delete: (key: string) => {
      if (failDelete || failKeys.has(key)) return Promise.reject(new Error('the bucket refused'))
      deleted.push(key)
      objects.delete(key)
      return Promise.resolve()
    }
  } as unknown as StorageService
  const logger = { setContext: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() }

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], builder =>
      builder.overrideProvider(StorageService).useValue(storage)
    )
    ctx = await seedTestContext(owner, app, prefix)
    indexKey = app.get<SellerIndexKey>(SELLER_INDEX_KEY, { strict: false })
    cipher = app.get(CredentialCipher, { strict: false })
    documents = app.get(FiscalDocumentsService)
    const prisma = createGuardedWorkerPrisma()
    runner = new DsrSellerExportRunner(
      prisma,
      new JobContext(prisma),
      new AuditService(prisma, logger as unknown as PinoLogger),
      storage,
      cipher,
      indexKey,
      logger as unknown as PinoLogger
    )
    expect(
      (
        await api(app, ctx.adminA, ctx.storeA)
          .put(ApiRoutes.fiscal.issuer)
          .send({
            providerId: SIMULATOR_PROVIDER_ID,
            legalName: 'Seller Export Issuer',
            taxId: 'ISSUER-TAX-ID',
            address: { line1: 'Calle 1', city: 'Ciudad' },
            environment: FiscalEnvironment.SANDBOX,
            issueOn: FiscalIssueOn.DELIVERED,
            credentials: { signingKey: SECRET }
          })
      ).status
    ).toBe(OK)
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  beforeEach(() => {
    objects.clear()
    deleted.length = 0
    puts = 0
    failDelete = false
    failKeys.clear()
    logger.error.mockClear()
    emailsOf(app).clear()
  })

  // One open request per seller: every case has a seller of its own
  const freshNumber = (): string => randomUUID().replace(/\D/g, '').slice(0, 9).padEnd(9, '7')
  const hashOf = (organizationId: string, number: string): string =>
    sellerDocumentHash(organizationId, DOCUMENT_TYPE, number, indexKey)

  // A purchase written as the owner with a seller that opens (the number and the name sealed), with its hash (or none: the index not made yet)
  async function purchaseOf(
    organizationId: string,
    number: string,
    options: { indexed?: boolean } = {}
  ): Promise<string> {
    const id = randomUUID()
    // Bound to its row (format 2), as a purchase is once the switch is on: the runner opens it only with the data of its row
    const sealed = Buffer.from(
      cipher.seal(
        { documentNumber: number, name: NAME },
        excludedSubjectSellerAad(organizationId, id)
      )
    )
    const hash = options.indexed === false ? null : hashOf(organizationId, number)
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, seller_document_hash, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
        VALUES (${id}, ${organizationId}, ${`seller-${id}`}, '2026-11-01'::date, ${DOCUMENT_TYPE}, ${sealed}, ${hash}, 1000, 0, 100, '1', '2', '2', '1', 'seller-export-suite')
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'transport of goods', 'service', 1000 FROM header`
    return id
  }

  // A purchase made through the api, with its invoice accepted
  async function invoicedPurchase(
    number: string,
    options: { submit?: boolean } = {}
  ): Promise<{ purchaseId: string; documentId: string }> {
    const record = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: { documentType: DOCUMENT_TYPE, documentNumber: number, name: NAME },
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
      })
    expect(record.status).toBe(CREATED)
    const purchaseId = (record.body as { id: string }).id
    const made = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.invoice(purchaseId))
      .send(ISSUE)
    expect(made.status).toBe(CREATED)
    const documentId = (made.body as { data: { id: string } }).data.id
    if (options.submit !== false) await documents.submit(ctx.orgA.id, documentId)
    // The api indexes the seller when it records the purchase: the hash is already the real one
    expect(
      (await owner.excludedSubjectPurchase.findUniqueOrThrow({ where: { id: purchaseId } }))
        .sellerDocumentHash
    ).toBe(hashOf(ctx.orgA.id, number))
    return { purchaseId, documentId }
  }
  // The simulator makes no file of the DTE nor of its representation (a real provider does): the rows of the evidence are written as the keeping of
  // it would, in the folder of the store of the document, clean, with their bytes in the (fake) bucket. `clean: false` leaves them unscanned.
  async function evidenceOf(documentId: string, clean = true): Promise<void> {
    for (const kind of [FiscalEvidenceKind.DTE_FILE, FiscalEvidenceKind.REPRESENTATION]) {
      const mediaId = randomUUID()
      const key = `stores/${ctx.storeA.id}/fiscal-evidence/${documentId}/${mediaId}/${kind}.json`
      objects.set(key, Buffer.from(`evidence of ${kind}`))
      await owner.media.create({
        data: {
          id: mediaId,
          storeId: ctx.storeA.id,
          purpose: MediaPurpose.FISCAL_EVIDENCE,
          fiscalDocumentId: documentId,
          fiscalEvidenceKind: kind,
          key,
          filename: `${kind}.json`,
          contentType: 'application/json',
          fileSize: 20,
          status: clean ? MediaStatus.CLEAN : MediaStatus.PENDING
        }
      })
    }
  }

  // An approved request of the seller (the state the export takes)
  async function approvedRequest(number: string, organizationId = ctx.orgA.id): Promise<string> {
    const id = randomUUID()
    await owner.dataSubjectRequest.create({
      data: {
        id,
        organizationId,
        storeId: null,
        type: DsrType.EXCLUDED_SUBJECT_SELLER,
        status: DsrStatus.IN_PROGRESS,
        subjectType: DsrType.EXCLUDED_SUBJECT_SELLER,
        requestedBy: ctx.adminA.id,
        verifiedAt: new Date(),
        deadlineAt: new Date(Date.now() + 30 * DAY_MS),
        approvals: [{ userId: 'someone', at: new Date().toISOString() }],
        sellerDocumentHash: hashOf(organizationId, number)
      }
    })
    return id
  }
  // The sweep of the organizations of this suite only: the database is shared with the other suites, whose requests are theirs
  const sweep = () => runner.run(Number.POSITIVE_INFINITY, new Date(), [ctx.orgA.id, ctx.orgB.id])
  const rowOf = (id: string) => owner.dataSubjectRequest.findUniqueOrThrow({ where: { id } })
  async function unzipOf(id: string): Promise<Record<string, Buffer>> {
    const row = await rowOf(id)
    const zip = objects.get(row.resultKey ?? '')
    if (zip === undefined || row.resultPasswordSealed === null) throw new Error('no file')
    const password = openDsrExportPassword(cipher, id, row.resultPasswordSealed)
    const reader = new ZipReader(new BlobReader(new Blob([new Uint8Array(zip)])), { password })
    const out: Record<string, Buffer> = {}
    for (const entry of await reader.getEntries()) {
      if (!entry.directory)
        out[entry.filename] = Buffer.from(await entry.getData(new Uint8ArrayWriter()))
    }
    await reader.close()
    return out
  }

  it('exports the purchases, the invoices and the files of the seller from the whole organization and nothing of another organization', async () => {
    const number = freshNumber()
    const invoiced = await invoicedPurchase(number)
    await evidenceOf(invoiced.documentId)
    const plain = await purchaseOf(ctx.orgA.id, number)
    // An invoice still queued, with a representation row: the seller is not given it as if it were a valid document
    const queued = await invoicedPurchase(number, { submit: false })
    await evidenceOf(queued.documentId)
    // The same document in another organization, and another seller of this one: neither is in the file
    const foreign = await purchaseOf(ctx.orgB.id, number)
    const other = await purchaseOf(ctx.orgA.id, freshNumber())
    const id = await approvedRequest(number)

    const report = await sweep()
    expect(report).toMatchObject({ exported: 1, failed: 0 })
    const row = await rowOf(id)
    // The request does not end here: the closing is the decision of a second person
    expect(row.status).toBe(DsrStatus.IN_PROGRESS)
    expect(row.resultKey).not.toBeNull()
    expect(row.resultPasswordSealed).not.toBeNull()
    expect(row.resultExpiresAt?.getTime()).toBeGreaterThan(
      Date.now() + (ComplianceConfig.DSR_EXPORT_LINK_DAYS - 1) * DAY_MS
    )
    // A file that ends well spends no try (a file made again after it expired must not end with the approvals wiped)
    expect(row.exportAttempts).toBe(0)

    const files = await unzipOf(id)
    const text = (name: string): unknown => JSON.parse(files[name]?.toString('utf8') ?? 'null')
    const purchases = text('purchases.json') as { id: string; seller: { documentNumber: string } }[]
    expect(purchases.map(p => p.id).sort()).toEqual(
      [invoiced.purchaseId, queued.purchaseId, plain].sort()
    )
    expect(purchases.map(p => p.id)).not.toContain(foreign)
    expect(purchases.map(p => p.id)).not.toContain(other)
    expect(purchases.every(p => p.seller.documentNumber === number)).toBe(true)
    const docs = text('documents.json') as {
      id: string
      purchaseId: string
      receiver: Record<string, unknown>
      files: { included: boolean }[]
    }[]
    expect(docs.map(d => d.id).sort()).toEqual([invoiced.documentId, queued.documentId].sort())
    // The receiver of each invoice is BOUND to its document (the api wrote it with the switch on): the export opens it with its own data
    for (const d of docs) expect(d.receiver['name']).toBe(NAME)
    expect(
      docs.find(d => d.id === invoiced.documentId)?.files.filter(f => f.included)
    ).toHaveLength(2)
    expect(docs.find(d => d.id === queued.documentId)?.files).toEqual([])
    // The two files of the invoice are in the ZIP as bytes, and the manifest says what is not in it in the words of this request
    const manifest = text('manifest.json') as {
      notIncluded: string[]
      counts: Record<string, number>
      notice: string
    }
    expect(manifest.counts).toMatchObject({ purchases: 3, documents: 2, files: 2 })
    // The copy says it is not an erasure, and why the buyer keeps the records
    expect(manifest.notice).toContain('does not erase')
    // No article and no term as fact: that reading is the accountant's, in the plan
    expect(manifest.notice).not.toMatch(/art\.|ten years|147/)
    expect(manifest.notIncluded.join(' ')).toContain('proof of identity')
    expect(Object.keys(files).filter(name => name.startsWith('files/'))).toHaveLength(2)

    // The audit says who and how many, never the number, the hash or the name; no mail leaves
    const [entry] = await waitForAuditEntries(owner, {
      action: AuditAction.DSR_EXPORT_COMPLETED,
      resourceId: id
    })
    expect(entry?.metadata).toMatchObject({ type: DsrType.EXCLUDED_SUBJECT_SELLER })
    const trail = JSON.stringify(
      await owner.auditLog.findMany({ where: { organizationId: ctx.orgA.id } })
    )
    for (const secret of [number, NAME, hashOf(ctx.orgA.id, number)])
      expect(trail).not.toContain(secret)
    expect(emailsOf(app).jobs).toHaveLength(0)
    // A second run takes nothing: the file exists
    expect(await sweep()).toMatchObject({ exported: 0 })
  })

  it('waits while a file of an accepted invoice is not clean, and after the last try gives the request back to the reviewers with nothing left in the bucket', async () => {
    const number = freshNumber()
    const invoiced = await invoicedPurchase(number)
    // The files exist but the scan has not called them clean
    await evidenceOf(invoiced.documentId, false)
    const id = await approvedRequest(number)
    // Each night is one try that fails and waits; the last one spends the tries and the request goes back to the reviewers
    const lastTry = ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS
    for (let attempt = 1; attempt < lastTry; attempt += 1) {
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttemptedAt: null }
      })
      expect(await sweep()).toMatchObject({ exported: 0, failed: 1 })
      const row = await rowOf(id)
      expect(row.resultKey).toBeNull()
      expect(row.exportFailureCode).toBe(DsrFailureCodes.EXPORT_EVIDENCE_PENDING)
      expect(row.exportAttempts).toBe(attempt)
    }
    await owner.dataSubjectRequest.update({ where: { id }, data: { exportAttemptedAt: null } })
    expect(await sweep()).toMatchObject({ exported: 0, failed: 1, returned: 1 })
    const given = await rowOf(id)
    expect(given.status).toBe(DsrStatus.MANUAL_REVIEW)
    expect(given.approvals).toEqual([])
    expect(given.sellerDocumentHash).toBe(hashOf(ctx.orgA.id, number))
    // Nothing is left in the bucket under the key of the request, and the sealed password never was written
    expect(deleted.length).toBeGreaterThan(0)
    expect(given.resultKey).toBeNull()
    expect(given.resultPasswordSealed).toBeNull()
  })

  it('refuses a partial file while a purchase still waits for the index', async () => {
    const number = freshNumber()
    // In the other organization: a purchase that stays unindexed would stop every other export of the one it is in
    await purchaseOf(ctx.orgB.id, number)
    await purchaseOf(ctx.orgB.id, number, { indexed: false })
    const id = await approvedRequest(number, ctx.orgB.id)
    expect(await sweep()).toMatchObject({ exported: 0, failed: 1 })
    expect((await rowOf(id)).exportFailureCode).toBe(DsrFailureCodes.EXPORT_INDEX_INCOMPLETE)
    expect((await rowOf(id)).resultKey).toBeNull()
  })

  describe('two workers, the lease and the tries', () => {
    it('lets one worker export a request when two run at once, and never deletes the object of the winner', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      const other = new DsrSellerExportRunner(
        createGuardedWorkerPrisma(),
        new JobContext(createGuardedWorkerPrisma()),
        new AuditService(createGuardedWorkerPrisma(), logger as unknown as PinoLogger),
        storage,
        cipher,
        indexKey,
        logger as unknown as PinoLogger
      )
      const only = [ctx.orgA.id]
      const reports = await Promise.all([
        runner.run(Number.POSITIVE_INFINITY, new Date(), only),
        other.run(Number.POSITIVE_INFINITY, new Date(), only)
      ])
      expect(reports.reduce((sum, report) => sum + report.exported, 0)).toBe(1)
      expect(puts).toBe(1)
      const row = await rowOf(id)
      expect(row.resultKey).not.toBeNull()
      expect(objects.has(row.resultKey ?? '')).toBe(true)
      // The winner takes out the objects of the OTHER tries and never its own
      expect(deleted).not.toContain(row.resultKey)
    })

    it('skips a request whose row another transaction holds, writes and deletes nothing, and exports it once the lock goes', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      // FOR KEY SHARE does not stop the claim (an UPDATE of non-key columns) but does stop `FOR UPDATE SKIP LOCKED` of the build
      const holder = new pg.Client({ connectionString: connectionUrls().owner })
      await holder.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT id FROM data_subject_requests WHERE id = $1 FOR KEY SHARE', [id])
        expect(await sweep()).toMatchObject({ exported: 0, skipped: 1, failed: 0 })
        expect(puts).toBe(0)
        expect(deleted).toEqual([])
        expect((await rowOf(id)).resultKey).toBeNull()
      } finally {
        await holder.query('ROLLBACK')
        await holder.end()
      }
      // The lease of that try has to pass before the next one
      await owner.dataSubjectRequest.update({ where: { id }, data: { exportAttemptedAt: null } })
      expect(await sweep()).toMatchObject({ exported: 1 })
    })

    it('does not take a request inside the lease of its last try, and takes it after', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgB.id, number)
      // The other organization has a purchase still to index (the case above): every try there fails, which is what leaves a try on record
      const id = await approvedRequest(number, ctx.orgB.id)
      expect(await sweep()).toMatchObject({ exported: 0, failed: 1 })
      expect((await rowOf(id)).exportAttempts).toBe(1)
      // Immediately after: nobody touches it
      expect(await sweep()).toMatchObject({ exported: 0, failed: 0, skipped: 0 })
      expect((await rowOf(id)).exportAttempts).toBe(1)
      await owner.dataSubjectRequest.update({
        where: { id },
        data: {
          exportAttemptedAt: new Date(Date.now() - ComplianceConfig.DSR_EXPORT_LEASE_MS - 1000)
        }
      })
      expect(await sweep()).toMatchObject({ failed: 1 })
      expect((await rowOf(id)).exportAttempts).toBe(2)
    })

    it('deletes only the object of its own try when a try fails, never the one a later try wrote', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgB.id, number)
      // Every try in this organization fails (a purchase still to index); a later try of the same request already wrote its object
      const id = await approvedRequest(number, ctx.orgB.id)
      // This try is the second (the increment of the claim), a later one wrote the third
      await owner.dataSubjectRequest.update({ where: { id }, data: { exportAttempts: 1 } })
      const later = StorageKeys.dsrSellerExport(id, 3)
      objects.set(later, Buffer.from('the zip of a later try'))
      expect(await sweep()).toMatchObject({ exported: 0, failed: 1 })
      expect(deleted).toEqual([StorageKeys.dsrSellerExport(id, 2)])
      expect(objects.has(later)).toBe(true)
    })

    it('takes the object of a try that died with no trace out when a later try ends, and the late ones with the file when it goes with its date', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      // Try 1 died after its put (no catch ran): its object is in the bucket and no row names it. Try 2 is the one that ends well.
      const orphan = StorageKeys.dsrSellerExport(id, 1)
      objects.set(orphan, Buffer.from('the zip of a dead try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttempts: 1, exportAttemptedAt: null }
      })
      expect(await sweep()).toMatchObject({ exported: 1 })
      const kept = (await rowOf(id)).resultKey ?? ''
      expect(kept).toBe(StorageKeys.dsrSellerExport(id, 2))
      // The try that ended well takes out the one that died
      expect(objects.has(orphan)).toBe(false)
      // And one a late, hung try writes afterwards is taken by the purge with the file
      const late = StorageKeys.dsrSellerExport(id, 3)
      objects.set(late, Buffer.from('the zip of a hung try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { resultExpiresAt: new Date(Date.now() - 1000) }
      })
      expect(await sweep()).toMatchObject({ purged: 1 })
      expect(objects.has(kept)).toBe(false)
      expect(objects.has(late)).toBe(false)
    })

    it('does the same when the request is rejected after its file was made', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      const orphan = StorageKeys.dsrSellerExport(id, 1)
      objects.set(orphan, Buffer.from('the zip of a dead try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttempts: 1, exportAttemptedAt: null }
      })
      expect(await sweep()).toMatchObject({ exported: 1 })
      const kept = (await rowOf(id)).resultKey ?? ''
      expect(objects.has(orphan)).toBe(false)
      const late = StorageKeys.dsrSellerExport(id, 3)
      objects.set(late, Buffer.from('the zip of a hung try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { status: DsrStatus.REJECTED, sellerDocumentHash: null }
      })
      expect(await sweep()).toMatchObject({ purged: 1 })
      expect(objects.has(kept)).toBe(false)
      expect(objects.has(late)).toBe(false)
    })

    it('takes the object of a dead try off a request that was rejected without ever exporting', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      const orphan = StorageKeys.dsrSellerExport(id, 1)
      objects.set(orphan, Buffer.from('the zip of a dead try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttempts: 1, status: DsrStatus.REJECTED, sellerDocumentHash: null }
      })
      expect(await sweep()).toMatchObject({ purged: 1 })
      expect(objects.has(orphan)).toBe(false)
      // Once cleared the next night does not look again
      expect((await rowOf(id)).exportAttempts).toBe(0)
      expect(await sweep()).toMatchObject({ purged: 0 })
    })

    it('keeps the count and audits nothing when a delete of a dead try fails, and finishes the next night', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      const orphan = StorageKeys.dsrSellerExport(id, 1)
      objects.set(orphan, Buffer.from('the zip of a dead try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttempts: 1, status: DsrStatus.REJECTED, sellerDocumentHash: null }
      })
      // A live request with tries and its object in the same sweep: the object stays whatever happens to the rejected one
      const liveNumber = freshNumber()
      await purchaseOf(ctx.orgA.id, liveNumber)
      const live = await approvedRequest(liveNumber)
      const liveKey = StorageKeys.dsrSellerExport(live, 1)
      objects.set(liveKey, Buffer.from('the zip of a try in flight'))
      await owner.dataSubjectRequest.update({
        where: { id: live },
        data: { exportAttempts: 1, exportAttemptedAt: new Date() }
      })
      failDelete = true
      expect(await sweep()).toMatchObject({ purged: 0 })
      expect(objects.has(orphan)).toBe(true)
      expect((await rowOf(id)).exportAttempts).toBe(1)
      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.DSR_EXPORT_PURGED, resourceId: id }
        })
      ).toBe(0)
      // The bucket is back: the same request is looked at again and finished
      failDelete = false
      expect(await sweep()).toMatchObject({ purged: 1 })
      expect(objects.has(orphan)).toBe(false)
      expect(objects.has(liveKey)).toBe(true)
      expect((await rowOf(id)).exportAttempts).toBe(0)
    })

    it('leaves alone a live request with tries and one of another organization', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      // Live: approved, a try recorded inside its lease, its object is the try in flight's
      const live = await approvedRequest(number)
      const liveKey = StorageKeys.dsrSellerExport(live, 1)
      objects.set(liveKey, Buffer.from('the zip of a try in flight'))
      await owner.dataSubjectRequest.update({
        where: { id: live },
        data: { exportAttempts: 1, exportAttemptedAt: new Date() }
      })
      // Another organization, rejected with tries: not in the organizations of this sweep
      const foreign = await approvedRequest(freshNumber(), ctx.orgB.id)
      const foreignKey = StorageKeys.dsrSellerExport(foreign, 1)
      objects.set(foreignKey, Buffer.from('the zip of another organization'))
      await owner.dataSubjectRequest.update({
        where: { id: foreign },
        data: { exportAttempts: 1, status: DsrStatus.REJECTED, sellerDocumentHash: null }
      })
      expect(await runner.run(Number.POSITIVE_INFINITY, new Date(), [ctx.orgA.id])).toMatchObject({
        purged: 0,
        exported: 0
      })
      expect(objects.has(liveKey)).toBe(true)
      expect(objects.has(foreignKey)).toBe(true)
      expect((await rowOf(live)).exportAttempts).toBe(1)
      expect((await rowOf(foreign)).exportAttempts).toBe(1)
    })

    it('does not touch the tries of a customer request that was rejected (the column is the same one)', async () => {
      const id = randomUUID()
      await owner.dataSubjectRequest.create({
        data: {
          id,
          organizationId: ctx.orgA.id,
          storeId: ctx.storeA.id,
          type: DsrType.ACCESS,
          status: DsrStatus.REJECTED,
          subjectType: 'customer',
          verifiedAt: new Date(),
          deadlineAt: new Date(Date.now() + 30 * DAY_MS),
          exportAttempts: 2
        }
      })
      await sweep()
      expect((await rowOf(id)).exportAttempts).toBe(2)
      expect(
        await owner.auditLog.count({
          where: { action: AuditAction.DSR_EXPORT_PURGED, resourceId: id }
        })
      ).toBe(0)
    })

    it('only looks at a rejected request that tried and left nothing: the count goes to 0, one audit says nothing was found, and it is not a purge', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { exportAttempts: 2, status: DsrStatus.REJECTED, sellerDocumentHash: null }
      })
      expect(await sweep()).toMatchObject({ purged: 0 })
      expect((await rowOf(id)).exportAttempts).toBe(0)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_EXPORT_PURGED,
        resourceId: id
      })
      expect(entry?.metadata).toEqual({
        type: DsrType.EXCLUDED_SUBJECT_SELLER,
        orphan: 'checked',
        objects: 0
      })
    })

    it('keeps the key of the file when the delete of ANOTHER try fails, and tries again the next night', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      expect(await sweep()).toMatchObject({ exported: 1 })
      const kept = (await rowOf(id)).resultKey ?? ''
      const late = StorageKeys.dsrSellerExport(id, 3)
      objects.set(late, Buffer.from('the zip of a hung try'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { resultExpiresAt: new Date(Date.now() - 1000) }
      })
      // Only the late key is refused. The file of the request is deleted first, so for one night the row names an object that is not there: the
      // download answers 409 for that (it asks the bucket before it hands anything over)
      failKeys.add(late)
      expect(await sweep()).toMatchObject({ purged: 0 })
      expect((await rowOf(id)).resultKey).toBe(kept)
      expect(objects.has(late)).toBe(true)
      failKeys.clear()
      expect(await sweep()).toMatchObject({ purged: 1 })
      expect((await rowOf(id)).resultKey).toBeNull()
      expect(objects.has(late)).toBe(false)
    })

    it('returns a request that spent every try without ending, with no approvals, and deletes the object a dead try may have left', async () => {
      const id = await approvedRequest(freshNumber())
      const keys = Array.from({ length: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS }, (_, i) =>
        StorageKeys.dsrSellerExport(id, i + 1)
      )
      for (const key of keys) objects.set(key, Buffer.from('a zip a dead try left'))
      await owner.dataSubjectRequest.update({
        where: { id },
        data: {
          exportAttempts: ComplianceConfig.DSR_EXPORT_MAX_ATTEMPTS,
          exportAttemptedAt: new Date(Date.now() - ComplianceConfig.DSR_EXPORT_LEASE_MS - 1000)
        }
      })
      expect(await sweep()).toMatchObject({ returned: 1, exported: 0 })
      const row = await rowOf(id)
      expect(row.status).toBe(DsrStatus.MANUAL_REVIEW)
      expect(row.approvals).toEqual([])
      expect(row.exportAttempts).toBe(0)
      // Every try's object goes, not only the last one's
      for (const key of keys) {
        expect(deleted).toContain(key)
        expect(objects.has(key)).toBe(false)
      }
    })
  })

  it('deletes the file with a rejection and with its date, and clears the key and the password', async () => {
    const number = freshNumber()
    await purchaseOf(ctx.orgA.id, number)
    const expiring = await approvedRequest(number)
    expect(await sweep()).toMatchObject({ exported: 1 })
    const key = (await rowOf(expiring)).resultKey ?? ''
    expect(objects.has(key)).toBe(true)
    await owner.dataSubjectRequest.update({
      where: { id: expiring },
      data: { resultExpiresAt: new Date(Date.now() - 1000) }
    })
    expect(await sweep()).toMatchObject({ purged: 1 })
    expect(objects.has(key)).toBe(false)
    expect(await rowOf(expiring)).toMatchObject({ resultKey: null, resultPasswordSealed: null })
    // The lease of the last try has to pass before the key that is clear is made again
    await owner.dataSubjectRequest.update({
      where: { id: expiring },
      data: { exportAttemptedAt: null }
    })
    // The same file, now exported again (the key is clear): a rejection takes it at once
    expect(await sweep()).toMatchObject({ exported: 1 })
    const again = (await rowOf(expiring)).resultKey ?? ''
    await owner.dataSubjectRequest.update({
      where: { id: expiring },
      data: { status: DsrStatus.REJECTED, sellerDocumentHash: null }
    })
    expect(await sweep()).toMatchObject({ purged: 1 })
    expect(objects.has(again)).toBe(false)
  })

  describe('the link of the reviewer', () => {
    const download = (id: string, actor = ctx.adminA, store = ctx.storeA) =>
      api(app, actor, store).post(ApiRoutes.compliance.dsrSellerExportDownload(id))

    it('hands nothing over for a file past its date or one the bucket no longer holds', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      expect(await sweep()).toMatchObject({ exported: 1 })
      const key = (await rowOf(id)).resultKey ?? ''
      expect((await download(id)).status).toBe(OK)
      // The bucket lost it (a lifecycle rule, a purge race)
      const bytes = objects.get(key)
      objects.delete(key)
      expect((await download(id)).status).toBe(CONFLICT)
      objects.set(key, bytes ?? Buffer.alloc(0))
      expect((await download(id)).status).toBe(OK)
      // Past its date
      await owner.dataSubjectRequest.update({
        where: { id },
        data: { resultExpiresAt: new Date(Date.now() - 1000) }
      })
      const late = await download(id)
      expect(late.status).toBe(CONFLICT)
      expect((late.body as { error?: { code?: string } }).error?.code).toBe(
        ErrorCodes.DSR_SELLER_EXPORT_NOT_READY
      )
    })

    it('hands the signed link and the password once, audited without either, and only inside the organization', async () => {
      const number = freshNumber()
      await purchaseOf(ctx.orgA.id, number)
      const id = await approvedRequest(number)
      // Nothing yet
      expect((await download(id)).status).toBe(CONFLICT)
      expect(await sweep()).toMatchObject({ exported: 1 })
      const answer = await download(id)
      expect(answer.status).toBe(OK)
      const body = answer.body as { url: string; password: string; filename: string }
      const row = await rowOf(id)
      expect(body.password).toBe(
        openDsrExportPassword(cipher, id, row.resultPasswordSealed ?? new Uint8Array())
      )
      expect(answer.headers['cache-control']).toMatch(/no-store/)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.DSR_EXPORT_DOWNLOADED,
        resourceId: id
      })
      expect(entry?.metadata).toEqual({ type: DsrType.EXCLUDED_SUBJECT_SELLER, via: 'reviewer' })
      expect(entry?.userId).toBe(ctx.adminA.id)
      expect(JSON.stringify(entry)).not.toContain(body.password)
      expect(JSON.stringify(entry)).not.toContain(body.url)
      // Another organization's reviewer finds nothing, an id that does not exist is the same answer, and one without both permissions is refused
      expect((await download(id, ctx.adminB, ctx.storeB)).status).toBe(NOT_FOUND)
      expect((await download(randomUUID())).status).toBe(NOT_FOUND)
      const onlyPurchases = await actorWithPermissions(owner, app, {
        prefix,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        name: 'onlyPurchasesExport',
        permissions: [Permissions.FINANCE_MANAGE_PURCHASES]
      })
      expect((await download(id, onlyPurchases)).status).toBe(FORBIDDEN)
      // A rejected request hands nothing over
      await owner.dataSubjectRequest.update({ where: { id }, data: { status: DsrStatus.REJECTED } })
      const refused = await download(id)
      expect(refused.status).toBe(CONFLICT)
      expect((refused.body as { error?: { code?: string } }).error?.code).toBe(
        ErrorCodes.DSR_SELLER_EXPORT_NOT_READY
      )
    })
  })
})
