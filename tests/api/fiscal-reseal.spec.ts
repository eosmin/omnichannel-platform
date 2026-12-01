import { randomBytes, randomInt, randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'
import pg from 'pg'

import {
  CredentialCipher,
  customerFiscalDataAad,
  excludedSubjectSellerAad,
  fiscalContingencyResponsibleAad,
  fiscalDocumentPayloadAad,
  fiscalDocumentReceiverAad,
  fiscalDocumentVoidEventAad,
  fiscalIssuerCredentialsAad,
  isBoundSealed
} from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import { connectionUrls, type OwnerClient, DatabaseRoles } from '@platform/core/database-testing'
import { FiscalReseal } from '@platform/core/domain'
import { FiscalResealService, type FiscalResealUnit } from '@platform/fiscal/runtime'

import { createCustomer, createOrder } from '../builders'
import { createTestApp } from '../helpers/app'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { withoutBoundCheck } from '../helpers/sealed-fixture'
import { eraseSellerByHand } from '../helpers/seller-erase'
import { onWorkerDatabase } from '../helpers/worker-db'

// The re-seal of the fiscal values after a rotation of CREDENTIALS_ENCRYPTION_KEY (Step 7.3-S11b-1). Keys are made on the fly (never a real
// one, never one in the repo). What is proved: a value sealed with the old key is sealed again with the new one, a decided document too and
// only through the function the guard recognises; a value that opens with neither key is left byte for byte as it was and does not stop the
// rest; a second run changes nothing; no role of the application can open the door of the guard by setting its name.
describe('The re-seal of the fiscal values after a rotation of the key', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  const oldKey = randomBytes(32)
  const newKey = randomBytes(32)
  const strangerKey = randomBytes(32)
  const oldCipher = new CredentialCipher(oldKey)
  const newCipher = new CredentialCipher(newKey)
  const stranger = new CredentialCipher(strangerKey)
  const audited: unknown[] = []
  const logger = {
    setContext: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined
  } as unknown as PinoLogger
  // A value shaped like a sealed one (version byte, IV, tag), whatever its content
  const shaped = (): Buffer => Buffer.concat([Buffer.from([2]), randomBytes(40)])
  // The same, in the format of a value sealed without data: the columns refuse it since PR 4
  const shapedFormat1 = (): Buffer => Buffer.concat([Buffer.from([1]), randomBytes(40)])
  const receiverAad = (id: string): string => fiscalDocumentReceiverAad(ctx.orgA.id, id)
  const payloadAad = (id: string): string => fiscalDocumentPayloadAad(ctx.orgA.id, id)
  const eventAad = (id: string): string => fiscalDocumentVoidEventAad(ctx.orgA.id, id)
  const sellerAad = (id: string): string => excludedSubjectSellerAad(ctx.orgA.id, id)
  const raw = new pg.Client({ connectionString: connectionUrls().owner })
  const RECEIVER_FIXTURE = { taxId: '0614-010101-101-1', name: 'Ana Receptora' }

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], onWorkerDatabase())
    ctx = await seedTestContext(owner, app, prefix)
    await raw.connect()
    await owner.fiscalIssuer.upsert({
      where: { organizationId: ctx.orgA.id },
      create: {
        organizationId: ctx.orgA.id,
        providerId: 'simulator',
        legalName: 'reseal-issuer',
        taxId: 'RESEAL-TAX',
        address: { line1: 'x' },
        environment: 'sandbox'
      },
      update: {}
    })
  })
  afterAll(async () => {
    await raw.end().catch(() => undefined)
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  const unit: FiscalResealUnit = work => app.get(JobContext).inOrganization(ctx.orgA.id, work)
  const service = (cipher: CredentialCipher): FiscalResealService =>
    new FiscalResealService(
      app.get(PrismaService),
      cipher,
      { log: (entry: unknown) => audited.push(entry) } as never,
      logger
    )
  const rotated = (): CredentialCipher => new CredentialCipher(newKey, oldKey)

  async function makeDocument(
    status: string,
    sealer: CredentialCipher,
    content: Record<string, unknown>,
    // The signed event of a voided document, sealed with `eventSealer` (its own key, so a case can hold one nobody opens)
    event?: { sealer: CredentialCipher; content: Record<string, unknown> },
    // Written as before the binding (format 1): only with the CHECK of the three columns off (`withoutBoundCheck`)
    unbound = false
  ): Promise<string> {
    const dataOf = (aad: string): string | undefined => (unbound ? undefined : aad)
    const order = await createOrder(owner, { storeId: ctx.storeA.id })
    const id = randomUUID()
    const row = await owner.fiscalDocument.create({
      data: {
        id,
        organizationId: ctx.orgA.id,
        storeId: ctx.storeA.id,
        orderId: order.id,
        sequenceNumber: randomInt(1_000_000, 2_000_000_000),
        documentType: 'pending',
        status,
        providerId: 'simulator',
        environment: 'sandbox',
        issuerSnapshot: {},
        linesSnapshot: { lines: [] },
        receiverEncrypted: new Uint8Array(
          sealer.seal(
            {
              taxId: content['taxId'] ?? 'T-1',
              ...(content['name'] === undefined ? {} : { name: content['name'] })
            },
            dataOf(receiverAad(id))
          )
        ),
        builtPayloadEncrypted: new Uint8Array(
          sealer.seal({ payload: content }, dataOf(payloadAad(id)))
        ),
        totalCents: 1999,
        taxCents: 0,
        // What the table asks of a voided document
        ...(status === 'voided'
          ? { voidReason: 'reseal fixture', voidedBy: randomUUID(), voidedAt: new Date() }
          : {}),
        ...(event === undefined
          ? {}
          : {
              voidEventEncrypted: new Uint8Array(
                event.sealer.seal(event.content, dataOf(eventAad(id)))
              )
            })
      },
      select: { id: true }
    })
    return row.id
  }

  it('seals again a live, an accepted and a voided document, the customer data and the issuer credentials, and only the new key opens them', async () => {
    const live = await makeDocument('queued', oldCipher, { taxId: 'LIVE-TAX' })
    const accepted = await makeDocument('accepted', oldCipher, { taxId: 'ACCEPTED-TAX' })
    const voided = await makeDocument('voided', oldCipher, { taxId: 'VOIDED-TAX' })
    const customer = await createCustomer(owner, { storeId: ctx.storeA.id })
    const fiscalDataId = randomUUID()
    const customerAad = customerFiscalDataAad(ctx.storeA.id, fiscalDataId)
    await owner.customerFiscalData.create({
      data: {
        id: fiscalDataId,
        storeId: ctx.storeA.id,
        customerId: customer.id,
        dataEncrypted: new Uint8Array(oldCipher.seal({ taxId: 'CUSTOMER-TAX' }, customerAad))
      }
    })
    const issuerAad = fiscalIssuerCredentialsAad(ctx.orgA.id)
    await owner.fiscalIssuer.update({
      where: { organizationId: ctx.orgA.id },
      data: {
        credentialsEncrypted: new Uint8Array(
          oldCipher.seal({ signingKey: 'fake-signing-key' }, issuerAad)
        )
      }
    })
    const contingencyId = randomUUID()
    const contingencyAad = fiscalContingencyResponsibleAad(ctx.orgA.id, contingencyId)
    const contingency = await owner.fiscalContingency.create({
      data: {
        id: contingencyId,
        organizationId: ctx.orgA.id,
        providerId: 'simulator',
        environment: 'sandbox',
        status: 'reported',
        reportedAt: new Date(),
        windowEndsAt: new Date(Date.now() + 3_600_000),
        origin: 'user',
        reason: 'reseal fixture',
        eventCode: randomUUID(),
        startedAt: new Date(),
        endedAt: new Date(),
        responsibleEncrypted: new Uint8Array(
          oldCipher.seal({ name: 'RESPONSIBLE-NAME' }, contingencyAad)
        )
      },
      select: { id: true }
    })
    audited.length = 0

    const report = await service(rotated()).run(ctx.orgA.id, unit)

    expect(report).toMatchObject({ enabled: true, failed: {}, conflicts: 0, truncated: false })
    // three documents, one customer, one issuer, one contingency
    expect(report.resealed).toBe(6)
    for (const id of [live, accepted, voided]) {
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
      expect(newCipher.open(row.receiverEncrypted, receiverAad(id))).toBeDefined()
      expect(
        newCipher.open(row.builtPayloadEncrypted ?? new Uint8Array(), payloadAad(id))
      ).toBeDefined()
      expect(() => oldCipher.open(row.receiverEncrypted, receiverAad(id))).toThrow()
      expect(row.status).toBe(id === live ? 'queued' : id === accepted ? 'accepted' : 'voided')
    }
    const customerRow = await owner.customerFiscalData.findUniqueOrThrow({
      where: { customerId: customer.id }
    })
    expect(newCipher.open(customerRow.dataEncrypted, customerAad)).toEqual({
      taxId: 'CUSTOMER-TAX'
    })
    const issuer = await owner.fiscalIssuer.findUniqueOrThrow({
      where: { organizationId: ctx.orgA.id }
    })
    expect(newCipher.open(issuer.credentialsEncrypted ?? new Uint8Array(), issuerAad)).toEqual({
      signingKey: 'fake-signing-key'
    })
    const closed = await owner.fiscalContingency.findUniqueOrThrow({
      where: { id: contingency.id }
    })
    expect(newCipher.open(closed.responsibleEncrypted ?? new Uint8Array(), contingencyAad)).toEqual(
      {
        name: 'RESPONSIBLE-NAME'
      }
    )
    // One entry per value, with the kind and the row, and nothing of the content
    expect(audited).toHaveLength(6)
    expect(JSON.stringify(audited)).not.toMatch(/TAX|fake-signing-key|RESPONSIBLE/)

    // Idempotent: the second run finds every value current and writes nothing
    const again = await service(rotated()).run(ctx.orgA.id, unit)
    expect(again).toMatchObject({ resealed: 0, failed: {}, conflicts: 0 })
    expect(again.current).toBe(6)
  })

  it('seals again the signed event of a voided document: the new key opens it to the same content, the guard still refuses any other change, and a repeat writes nothing', async () => {
    const content = { event: { codigoGeneracion: 'EVENT-FIXTURE' }, signature: 'aaa.bbb.ccc' }
    const voided = await makeDocument(
      'voided',
      oldCipher,
      { taxId: 'VOIDED-EVENT-TAX' },
      {
        sealer: oldCipher,
        content
      }
    )
    audited.length = 0

    const report = await service(rotated()).run(ctx.orgA.id, unit)

    expect(report.resealed).toBeGreaterThanOrEqual(2)
    const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: voided } })
    expect(newCipher.open(row.voidEventEncrypted ?? new Uint8Array(), eventAad(voided))).toEqual(
      content
    )
    expect(() =>
      oldCipher.open(row.voidEventEncrypted ?? new Uint8Array(), eventAad(voided))
    ).toThrow()
    // The receiver, the payload and the event of the document: one entry per kind of value, never a value
    expect(audited.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(audited)).not.toMatch(/EVENT-FIXTURE|aaa\.bbb|VOIDED-EVENT-TAX/)
    expect(row.status).toBe('voided')

    const again = await service(rotated()).run(ctx.orgA.id, unit)
    expect(again).toMatchObject({ resealed: 0, conflicts: 0 })
  })

  // A purchase from an excluded subject (D20b): one statement writes the header and its concept, the total is checked when it commits
  async function makeExcludedPurchase(
    sealer: CredentialCipher,
    content: Record<string, unknown>
  ): Promise<string> {
    const id = randomUUID()
    await owner.$executeRaw`
      WITH header AS (
        INSERT INTO excluded_subject_purchases (id, organization_id, client_key, purchased_on, seller_document_type, seller_encrypted, amount_cents, vat_withheld_cents, income_tax_withheld_cents, operation_type, expense_class, sector, cost_type, created_by)
        VALUES (${id}, ${ctx.orgA.id}, ${`reseal-${id}`}, '2026-11-01'::date, '2', ${Buffer.from(sealer.seal(content, sellerAad(id)))}::bytea, 1000, 0, 100, '1', '2', '2', '1', 'reseal-suite')
        RETURNING id, organization_id)
      INSERT INTO excluded_subject_purchase_lines (id, organization_id, purchase_id, line_no, description, kind, amount_cents)
      SELECT ${randomUUID()}, organization_id, id, 1, 'service', 'service', 1000 FROM header`
    return id
  }

  // The owner takes a purchase out with the guards off for this alone: a value nobody opens would be counted by every later run of this suite
  async function removeExcludedPurchase(id: string): Promise<void> {
    await raw.query('BEGIN')
    try {
      await raw.query('ALTER TABLE excluded_subject_purchase_lines DISABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_purchases DISABLE TRIGGER USER')
      const lines = await raw.query<{ id: string }>(
        'SELECT id FROM excluded_subject_purchase_lines WHERE purchase_id = $1',
        [id]
      )
      for (const line of lines.rows) {
        await raw.query('DELETE FROM excluded_subject_purchase_lines WHERE id = $1', [line.id])
      }
      await raw.query('DELETE FROM excluded_subject_purchases WHERE id = $1', [id])
      await raw.query('ALTER TABLE excluded_subject_purchases ENABLE TRIGGER USER')
      await raw.query('ALTER TABLE excluded_subject_purchase_lines ENABLE TRIGGER USER')
      await raw.query('COMMIT')
    } catch (error) {
      await raw.query('ROLLBACK')
      throw error
    }
  }

  it('seals again the seller of a purchase from an excluded subject: the new key opens it, the old one does not, one nobody opens stays as it was, and a repeat writes nothing', async () => {
    const content = { documentNumber: '987654321', name: 'Seller Fixture Rotated' }
    const rotatedId = await makeExcludedPurchase(oldCipher, content)
    const lostId = await makeExcludedPurchase(stranger, { documentNumber: '1', name: 'Lost' })
    try {
      const lostBefore = await owner.excludedSubjectPurchase.findUniqueOrThrow({
        where: { id: lostId }
      })
      audited.length = 0

      const report = await service(rotated()).run(ctx.orgA.id, unit)

      expect(report.failed.key_mismatch).toBeGreaterThanOrEqual(1)
      const row = await owner.excludedSubjectPurchase.findUniqueOrThrow({
        where: { id: rotatedId }
      })
      expect(newCipher.open(row.sellerEncrypted, sellerAad(rotatedId))).toEqual(content)
      expect(() => oldCipher.open(row.sellerEncrypted, sellerAad(rotatedId))).toThrow()
      // Nothing else of the row moved, and what no key opens is byte for byte as it was
      expect(row).toMatchObject({ amountCents: 1000, incomeTaxWithheldCents: 100 })
      const lostAfter = await owner.excludedSubjectPurchase.findUniqueOrThrow({
        where: { id: lostId }
      })
      expect(
        Buffer.from(lostAfter.sellerEncrypted).equals(Buffer.from(lostBefore.sellerEncrypted))
      ).toBe(true)
      expect(JSON.stringify(audited)).not.toMatch(/987654321|Seller Fixture Rotated/)

      const again = await service(rotated()).run(ctx.orgA.id, unit)
      expect(again.resealed).toBe(0)
      expect(again.conflicts).toBe(0)
    } finally {
      await removeExcludedPurchase(lostId)
    }
  })

  it('leaves an erased seller out of the re-seal: an empty value is not a seal that no key opens', async () => {
    const id = await makeExcludedPurchase(newCipher, { documentNumber: '5', name: 'Erased Later' })
    try {
      // Sealed with the current key: a run counts nothing of it
      const before = await service(rotated()).run(ctx.orgA.id, unit)
      await eraseSellerByHand(id)
      const after = await service(rotated()).run(ctx.orgA.id, unit)
      expect(after.failed).toEqual(before.failed)
      expect(after.resealed).toBe(0)
      expect(after.conflicts).toBe(before.conflicts)
    } finally {
      await removeExcludedPurchase(id)
    }
  })

  it('lets nothing but the function change the sealed seller, and only that column', async () => {
    // Sealed with the current key, so a later run of the rotation finds it current and counts nothing
    const id = await makeExcludedPurchase(newCipher, { documentNumber: '1', name: 'Guarded' })
    const sealed = Buffer.from(
      newCipher.seal({ documentNumber: '1', name: 'Guarded' }, sellerAad(id))
    )
    // The owner itself, with no door: refused. With the door's setting on, any other column: refused
    await expect(
      owner.$executeRaw`UPDATE excluded_subject_purchases SET seller_encrypted = ${sealed}::bytea WHERE id = ${id}`
    ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/)
    await raw.query('BEGIN')
    try {
      await raw.query(`SELECT set_config('app.fiscal_reseal', 'on', true)`)
      await expect(
        raw.query(`UPDATE excluded_subject_purchases SET amount_cents = 5 WHERE id = $1`, [id])
      ).rejects.toThrow(/EXCLUDED_SUBJECT_IMMUTABLE/)
    } finally {
      await raw.query('ROLLBACK')
    }
    // The function is the worker's and nobody else's
    const has = async (role: string): Promise<boolean> =>
      (
        await raw.query<{ allowed: boolean }>(
          `SELECT has_function_privilege($1, 'fiscal_reseal_excluded_subject(text, text, bytea, bytea)', 'EXECUTE') AS allowed`,
          [role]
        )
      ).rows[0]?.allowed === true
    expect(await has(DatabaseRoles.WORKER)).toBe(true)
    expect(await has(DatabaseRoles.APP)).toBe(false)
  })

  it('leaves a value that opens with neither key byte for byte as it was, counts it and goes on with the rest', async () => {
    const lost = await makeDocument('accepted', stranger, { taxId: 'LOST-TAX' })
    const fine = await makeDocument('accepted', oldCipher, { taxId: 'FINE-TAX' })
    const before = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: lost } })

    const report = await service(rotated()).run(ctx.orgA.id, unit)

    // The receiver nobody opens is a failure of the re-seal; the step of the masks counts it apart and does not make the job fail again
    expect(report.failed).toEqual({ key_mismatch: 1 })
    expect(report.maskFailed).toEqual({ key_mismatch: 1 })
    expect(report.resealed).toBe(1)
    // No mask is guessed for it, and the one that opens has its mask
    const lostMasks = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: lost } })
    expect(lostMasks).toMatchObject({
      receiverMaskedAt: null,
      receiverNameMasked: null,
      receiverTaxIdMasked: null
    })
    expect(
      (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: fine } })).receiverMaskedAt
    ).not.toBeNull()
    const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: lost } })
    expect(Buffer.from(after.receiverEncrypted).equals(Buffer.from(before.receiverEncrypted))).toBe(
      true
    )
    expect(
      Buffer.from(after.builtPayloadEncrypted ?? []).equals(
        Buffer.from(before.builtPayloadEncrypted ?? [])
      )
    ).toBe(true)
    expect(
      newCipher.open(
        (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: fine } })).receiverEncrypted,
        receiverAad(fine)
      )
    ).toEqual({ taxId: 'FINE-TAX' })
  })

  it('does nothing and reads nothing when no previous key is held', async () => {
    const report = await service(newCipher).run(ctx.orgA.id, unit)
    expect(report).toMatchObject({ enabled: false, scanned: 0, resealed: 0 })
  })

  describe('the masked receiver of the documents', () => {
    it('calculates the masks of a live, an accepted and a voided document with the current key alone, changes nothing else, and a second run finds nothing', async () => {
      // A receiver nobody opens, made here so the case stands alone
      await makeDocument('accepted', stranger, { taxId: 'NOBODY-TAX' })
      const made = {
        live: await makeDocument('queued', newCipher, RECEIVER_FIXTURE),
        accepted: await makeDocument('accepted', newCipher, RECEIVER_FIXTURE),
        voided: await makeDocument('voided', newCipher, RECEIVER_FIXTURE)
      }
      const before = await owner.fiscalDocument.findMany({
        where: { id: { in: Object.values(made) } }
      })
      // No previous key is held: the masks are looked for all the same
      const report = await service(newCipher).run(ctx.orgA.id, unit)

      expect(report.masked).toBe(3)
      // The receiver left unreadable by an earlier case is counted by its code, with no content
      expect(report.failed).toEqual({})
      expect(report.maskFailed.key_mismatch).toBeGreaterThanOrEqual(1)
      expect(Object.keys(report.maskFailed)).toEqual(['key_mismatch'])
      expect(JSON.stringify(report)).not.toMatch(/Receptora|0614/)
      for (const row of before) {
        const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: row.id } })
        expect(after.receiverNameMasked).toBe('A***********')
        expect(after.receiverTaxIdMasked).toBe('********1011')
        expect(after.receiverMaskedAt).not.toBeNull()
        // Only the masked columns changed: the sealed ones are the same bytes, and so is the status
        expect(
          Buffer.from(after.receiverEncrypted).equals(Buffer.from(row.receiverEncrypted))
        ).toBe(true)
        expect(after.status).toBe(row.status)
        expect(after.totalCents).toBe(row.totalCents)
      }
      const again = await service(newCipher).run(ctx.orgA.id, unit)
      expect(again.masked).toBe(0)
      expect(again.conflicts).toBe(0)
    })

    it('keeps a receiver with no name or tax id as "calculated" with both masks empty, and a short tax id shows nothing', async () => {
      const none = await makeDocument('accepted', newCipher, { taxId: '12345678' })
      await service(newCipher).run(ctx.orgA.id, unit)
      const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: none } })
      // Eight digits are fewer than nine: not a single digit of it is shown
      expect(row).toMatchObject({ receiverNameMasked: null, receiverTaxIdMasked: null })
      expect(row.receiverMaskedAt).not.toBeNull()
    })

    it('says in the table that a mask has one shape and a time, whoever writes it', async () => {
      const id = await makeDocument('queued', newCipher, RECEIVER_FIXTURE)
      const write = (name: string | null, tax: string | null, at: string | null) =>
        raw.query(
          'UPDATE fiscal_documents SET receiver_name_masked = $2, receiver_tax_id_masked = $3, receiver_masked_at = $4 WHERE id = $1',
          [id, name, tax, at]
        )
      const now = new Date().toISOString()
      // A mask with no time, a name that shows more than its letter, a tax id that shows more than four digits
      await expect(write('A***********', null, null)).rejects.toMatchObject({ code: '23514' })
      await expect(write('Ana Receptora', null, now)).rejects.toMatchObject({ code: '23514' })
      await expect(write(null, '*****1234567', now)).rejects.toMatchObject({ code: '23514' })
      await expect(write(null, '********12ab', now)).rejects.toMatchObject({ code: '23514' })
      await expect(write('A***********', '********1011', now)).resolves.toBeDefined()
    })
  })

  describe('the guard of a reported contingency', () => {
    it('does not change its responsible by the setting alone, and the function is for the worker only', async () => {
      const row = await owner.fiscalContingency.findFirstOrThrow({
        where: { organizationId: ctx.orgA.id, status: 'reported' }
      })
      const inRole = async (role: string, work: () => Promise<unknown>) => {
        await raw.query('BEGIN')
        try {
          await raw.query(`SET LOCAL ROLE ${role}`)
          await raw.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
          return await work()
        } finally {
          await raw.query('ROLLBACK').catch(() => undefined)
        }
      }
      await expect(
        inRole(DatabaseRoles.WORKER, async () => {
          await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
          await raw.query(
            'UPDATE fiscal_contingencies SET responsible_encrypted = $2::bytea WHERE id = $1',
            [row.id, shaped()]
          )
        })
      ).rejects.toMatchObject({ message: expect.stringContaining('does not change') as string })
      await expect(
        inRole(DatabaseRoles.APP, () =>
          raw.query('SELECT fiscal_reseal_contingency($1, $2, $3::bytea, $4::bytea)', [
            ctx.orgA.id,
            row.id,
            row.responsibleEncrypted,
            shaped()
          ])
        )
      ).rejects.toMatchObject({ code: '42501' })
    })
  })

  describe('the guard of a decided document', () => {
    let documentId: string
    beforeAll(async () => {
      documentId = await makeDocument('accepted', newCipher, { taxId: 'GUARD-TAX' })
    })

    // The role is taken on the owner's connection like the other suites of row security do; the context lets the row be seen, so a refusal
    // is the guard's and not the policy's
    async function asRole<T>(role: string, work: () => Promise<T>): Promise<T> {
      await raw.query('BEGIN')
      try {
        await raw.query(`SET LOCAL ROLE ${role}`)
        await raw.query(
          "SELECT set_config('app.organization_ids', $1, true), set_config('app.store_ids', $2, true)",
          [ctx.orgA.id, ctx.storeA.id]
        )
        return await work()
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    }
    const swapSql = `UPDATE fiscal_documents SET receiver_encrypted = $2::bytea WHERE id = $1`

    it.each([DatabaseRoles.APP, DatabaseRoles.WORKER])(
      'is not opened by the setting alone for %s: the swap is still refused',
      async role => {
        await expect(
          asRole(role, async () => {
            await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
            await raw.query(swapSql, [documentId, Buffer.from('forged')])
          })
        ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
      }
    )

    it.each([
      [
        'fiscal_documents',
        'accepted',
        [
          'receiver_encrypted',
          'built_payload_encrypted',
          'void_event_encrypted',
          'receiver_name_masked',
          'receiver_tax_id_masked',
          'receiver_masked_at',
          'updated_at'
        ]
      ],
      ['fiscal_contingencies', 'reported', ['responsible_encrypted', 'updated_at']]
    ] as const)(
      'with the door OPEN, %s still refuses a change to every column that is not sealed (%s)',
      async (table, _status, sealed) => {
        const id =
          table === 'fiscal_documents'
            ? documentId
            : (
                await owner.fiscalContingency.findFirstOrThrow({
                  where: { organizationId: ctx.orgA.id }
                })
              ).id
        const columns = await raw.query<{ column_name: string; data_type: string }>(
          'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2',
          ['public', table]
        )
        // A different value for every type the two tables hold, so each column is changed on its own
        const changed = (name: string, type: string): string | null => {
          if (type === 'text' || type === 'character varying')
            return `'x' || coalesce("${name}", '')`
          if (type === 'integer' || type === 'bigint') return `coalesce("${name}", 0) + 1`
          if (type.startsWith('timestamp')) return `coalesce("${name}", now()) + interval '1 day'`
          if (type === 'jsonb' || type === 'json') return `'{"mutated": true}'::jsonb`
          if (type === 'boolean') return `NOT coalesce("${name}", false)`
          if (type === 'bytea') return `'\\x0102'::bytea`
          return null
        }
        const tried: string[] = []
        for (const { column_name: name, data_type: type } of columns.rows) {
          if ((sealed as readonly string[]).includes(name)) continue
          const value = changed(name, type)
          expect({ name, type, known: value !== null }).toEqual({ name, type, known: true })
          await raw.query('BEGIN')
          try {
            await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
            await expect(
              raw.query(`UPDATE ${table} SET "${name}" = ${value ?? 'NULL'} WHERE id = $1`, [id])
            ).rejects.toMatchObject({
              // The guard's own refusal; a decided row that is given a claim token is refused by the rule of S11a before it, and the purchase of a
              // document (D20c) is refused by the first check of the guard, in every state
              message: expect.stringMatching(
                /only the sealed|holds no claim token|the purchase of a fiscal document does not change/
              ) as string
            })
            tried.push(name)
          } finally {
            await raw.query('ROLLBACK').catch(() => undefined)
          }
        }
        // Every column but the sealed ones was tried (a column added later is tried too)
        expect(tried.length).toBe(columns.rows.length - sealed.length)
      }
    )

    const MASKED = ['receiver_name_masked', 'receiver_tax_id_masked', 'receiver_masked_at'] as const
    const maskedValue = (column: string): string =>
      column === 'receiver_masked_at'
        ? 'now()'
        : column === 'receiver_name_masked'
          ? "'Z***********'"
          : "'********9999'"

    it.each(
      ['platform_app', 'platform_worker'].flatMap(role => MASKED.map(column => [role, column]))
    )(
      'with the setting on but no function, %s cannot change %s of a decided document',
      async (role, column) => {
        await expect(
          asRole(role, async () => {
            await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
            await raw.query(
              `UPDATE fiscal_documents SET "${column}" = ${maskedValue(column)} WHERE id = $1`,
              [documentId]
            )
          })
        ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
        // And without the setting at all
        await expect(
          asRole(role, () =>
            raw.query(
              `UPDATE fiscal_documents SET "${column}" = ${maskedValue(column)} WHERE id = $1`,
              [documentId]
            )
          )
        ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
      }
    )

    describe('the function that writes a mask', () => {
      const callMask = (
        role: string,
        organizationId: string,
        receiver: Buffer,
        name: string | null,
        tax: string | null
      ) =>
        asRole(role, () =>
          raw.query<{ changed: boolean }>(
            'SELECT fiscal_mask_document($1, $2, $3::bytea, $4, $5) AS changed',
            [organizationId, documentId, receiver, name, tax]
          )
        )
      const currentReceiver = async (): Promise<Buffer> =>
        Buffer.from(
          (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } }))
            .receiverEncrypted
        )

      it('is for the worker only, and only for an organization in its context', async () => {
        const receiver = await currentReceiver()
        await expect(
          callMask('platform_app', ctx.orgA.id, receiver, 'A***********', null)
        ).rejects.toMatchObject({ code: '42501' })
        await expect(
          callMask('platform_worker', ctx.orgB.id, receiver, 'A***********', null)
        ).rejects.toMatchObject({ code: '42501' })
      })

      it('writes the three columns once, by compare-and-swap, and leaves a document whose receiver changed alone', async () => {
        const receiver = await currentReceiver()
        const stale = await callMask(
          'platform_worker',
          ctx.orgA.id,
          Buffer.from('not the row'),
          'A***********',
          null
        )
        expect(stale.rows[0]?.changed).toBe(false)
        expect(
          (await owner.fiscalDocument.findUniqueOrThrow({ where: { id: documentId } }))
            .receiverMaskedAt
        ).toBeNull()
        // The write is rolled back by asRole; the owner reads the row as the transaction left it
        await raw.query('BEGIN')
        try {
          await raw.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
          await raw.query('SET LOCAL ROLE platform_worker')
          const first = await raw.query<{ changed: boolean }>(
            'SELECT fiscal_mask_document($1, $2, $3::bytea, $4, $5) AS changed',
            [ctx.orgA.id, documentId, receiver, 'A***********', '********1011']
          )
          expect(first.rows[0]?.changed).toBe(true)
          // A second call finds the mask already there: it changes nothing
          const second = await raw.query<{ changed: boolean }>(
            'SELECT fiscal_mask_document($1, $2, $3::bytea, $4, $5) AS changed',
            [ctx.orgA.id, documentId, receiver, 'B***********', '********0000']
          )
          expect(second.rows[0]?.changed).toBe(false)
          const row = await raw.query<{ n: string; t: string }>(
            'SELECT receiver_name_masked AS n, receiver_tax_id_masked AS t FROM fiscal_documents WHERE id = $1',
            [documentId]
          )
          expect(row.rows[0]).toEqual({ n: 'A***********', t: '********1011' })
        } finally {
          await raw.query('ROLLBACK').catch(() => undefined)
        }
      })

      it('writes no text that is not a mask (a letter and a fill, a fill and four digits), whatever the worker sends', async () => {
        const receiver = await currentReceiver()
        for (const [name, tax] of [
          ['Ana Receptora', null],
          ['A', null],
          [null, '0614-010101-101-1'],
          [null, '061401010110']
        ] as const) {
          await expect(
            callMask('platform_worker', ctx.orgA.id, receiver, name, tax)
          ).rejects.toMatchObject({ code: '23514' })
        }
        await expect(
          callMask('platform_worker', ctx.orgA.id, receiver, null, null)
        ).resolves.toBeDefined()
      })

      it('puts the setting back to off before it returns, so the same transaction cannot go on writing a decided document', async () => {
        const receiver = await currentReceiver()
        await raw.query('BEGIN')
        try {
          await raw.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
          await raw.query('SET LOCAL ROLE platform_worker')
          await raw.query('SELECT fiscal_mask_document($1, $2, $3::bytea, $4, $5)', [
            ctx.orgA.id,
            documentId,
            receiver,
            'A***********',
            null
          ])
          const setting = await raw.query<{ v: string }>(
            `SELECT current_setting('${FiscalReseal.SETTING}', true) AS v`
          )
          expect(setting.rows[0]?.v).not.toBe('on')
          await expect(
            raw.query(
              "UPDATE fiscal_documents SET receiver_name_masked = 'Z***********' WHERE id = $1",
              [documentId]
            )
          ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
        } finally {
          await raw.query('ROLLBACK').catch(() => undefined)
        }
      })
    })

    // The door is "the setting is on AND the statement runs as the owner of the re-seal function". The owner is the owner of every definer
    // function, so the door admits whatever one of them writes. What keeps that safe is the closed list below, and the criterion is the
    // widest one: EVERY definer function (a trigger function too) whose text names either table in any form, with the quotes taken out.
    // A new one fails the case until a person has read it and added it here.
    const TOUCHES = /fiscal_(documents|contingencies)/i
    const mentions = (source: string): boolean => TOUCHES.test(source.replaceAll('"', ''))
    const MENTIONING = `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef AND replace(p.prosrc, '"', '') ~* 'fiscal_(documents|contingencies)'
       ORDER BY p.proname`
    // The closed list of the ones that WRITE: a new one is read by a person before it is added here
    const WRITERS = [
      // Gives up a refused invoice of an excluded subject through its own door (D16-B): status only, the evidence row in the same statement
      'fiscal_abandon_purchase_document',
      'fiscal_mask_document',
      'fiscal_reseal_contingency',
      'fiscal_reseal_document',
      'fiscal_reseal_void_event'
    ]
    // The ones that only READ, apart so the list above stays pure: `guard_excluded_subject_void_live_invoice` (a trigger on the voids of the
    // records of the purchases from an excluded subject) names `fiscal_documents` to look for an invoice `14` that is not voided, reading only
    // `kind`, `status`, `purchase_id` and `organization_id`; it never writes in it, and it holds no `UPDATE` of its own to give to the door
    // `fiscal_erase_seller_after_retention` and `fiscal_seller_erase_due_hashes` (DSR-seller PR 3) read `status`, `issued_at`, `created_at`, `voided_at`, `void_event_code`, `void_claim_key` and `purchase_id` to decide whether the retention of a seller ended; it writes only the purchase
    const READERS = [
      'fiscal_erase_seller_after_retention',
      'fiscal_seller_erase_due_hashes',
      'guard_excluded_subject_void_live_invoice'
    ]
    const EXPECTED = [...WRITERS, ...READERS].sort()

    it.each([
      ['UPDATE ONLY', 'UPDATE ONLY fiscal_documents SET total_cents = 1'],
      ['a quoted name', 'UPDATE "fiscal_documents" SET total_cents = 1'],
      ['a schema and a quoted name', 'UPDATE public."fiscal_documents" SET total_cents = 1'],
      ['MERGE INTO', 'MERGE INTO fiscal_contingencies t USING x ON true WHEN MATCHED THEN DELETE'],
      ['TRUNCATE', 'TRUNCATE fiscal_documents'],
      ['dynamic SQL', "EXECUTE format('UPDATE %I SET total_cents = 1', 'fiscal_documents')"],
      ['a mixed case name', 'delete from Fiscal_Contingencies'],
      ['a plain INSERT', 'INSERT INTO fiscal_documents DEFAULT VALUES']
    ])('the criterion of the closed list catches %s', (_form, source) => {
      expect(mentions(source)).toBe(true)
    })

    it('has exactly the expected definer functions that name a fiscal document or contingency, a trigger function or any other form included', async () => {
      const found = await raw.query<{ name: string }>(MENTIONING)
      expect(found.rows.map(row => row.name).sort()).toEqual(EXPECTED)
      // The criterion sees what the old one could not: a definer function of the owner, trigger or not, that writes in a form no regex of
      // INSERT/UPDATE/DELETE catches. Made and rolled back here.
      await raw.query('BEGIN')
      try {
        await raw.query(
          `CREATE FUNCTION public.zz_probe_only() RETURNS void LANGUAGE sql SECURITY DEFINER
             SET search_path = pg_catalog, public, pg_temp
             AS $f$ UPDATE ONLY "fiscal_documents" SET updated_at = now() WHERE false $f$`
        )
        await raw.query(
          `CREATE FUNCTION public.zz_probe_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
             SET search_path = pg_catalog, public, pg_temp
             AS $f$ BEGIN EXECUTE format('UPDATE %I SET updated_at = now()', 'fiscal_documents'); RETURN NEW; END $f$`
        )
        const probed = await raw.query<{ name: string }>(MENTIONING)
        expect(probed.rows.map(row => row.name).sort()).toEqual(
          [...EXPECTED, 'zz_probe_only', 'zz_probe_trigger'].sort()
        )
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    })

    it('does not let the worker make a function of the owner pass the door when it writes anything but the sealed and masked columns', async () => {
      // The attempt: the worker sets the setting by hand and calls ANOTHER definer function of the same owner that writes a decided
      // document. The statement runs as the owner, so the door is open; the guard then compares the whole row and refuses what is not a
      // sealed or masked column. (A function that writes only those columns would pass, which is why the list above is closed.)
      await raw.query('BEGIN')
      try {
        await raw.query(
          `CREATE FUNCTION pg_temp.write_total(p_id text) RETURNS void LANGUAGE sql SECURITY DEFINER
             SET search_path = pg_catalog, public, pg_temp
             AS $f$ UPDATE public.fiscal_documents SET total_cents = total_cents + 1 WHERE id = p_id $f$`
        )
        await raw.query('GRANT EXECUTE ON FUNCTION pg_temp.write_total(text) TO platform_worker')
        await raw.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
        await raw.query('SET LOCAL ROLE platform_worker')
        await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
        await expect(
          raw.query('SELECT pg_temp.write_total($1)', [documentId])
        ).rejects.toMatchObject({
          message: expect.stringContaining('only the sealed and masked columns') as string
        })
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    })

    it('does not let an accepted document be voided and have a mask changed in the same statement', async () => {
      const id = await makeDocument('accepted', newCipher, RECEIVER_FIXTURE)
      await raw.query('BEGIN')
      try {
        await expect(
          raw.query(
            `UPDATE fiscal_documents SET status = 'voided', void_reason = 'x', voided_by = $2, voided_at = now(),
               receiver_name_masked = 'X***********', receiver_masked_at = now() WHERE id = $1`,
            [id, randomUUID()]
          )
        ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    })

    it('without the setting, the worker and the application roles cannot change a sealed column of a decided document at all', async () => {
      for (const role of [DatabaseRoles.APP, DatabaseRoles.WORKER]) {
        await expect(
          asRole(role, () => raw.query(swapSql, [documentId, shaped()]))
        ).rejects.toMatchObject({ message: expect.stringContaining('immutable') as string })
      }
    })

    it('is not reached by the application role through the function: only the worker may call it', async () => {
      await expect(
        asRole(DatabaseRoles.APP, () =>
          raw.query(
            `SELECT ${FiscalReseal.FUNCTION}($1, $2, $3::bytea, $4::bytea, NULL::bytea, NULL::bytea)`,
            [ctx.orgA.id, documentId, Buffer.from('a'), Buffer.from('b')]
          )
        )
      ).rejects.toMatchObject({ code: '42501' })
    })

    it('refuses the function for an organization that is not in the context of the worker', async () => {
      await expect(
        asRole(DatabaseRoles.WORKER, () =>
          raw.query(
            `SELECT ${FiscalReseal.FUNCTION}($1, $2, $3::bytea, $4::bytea, NULL::bytea, NULL::bytea)`,
            [ctx.orgB.id, documentId, Buffer.from('a'), Buffer.from('b')]
          )
        )
      ).rejects.toMatchObject({ code: '42501' })
    })

    it('refuses a new receiver that is not shaped like a sealed value and a payload that is erased or invented', async () => {
      const current = await raw.query<{ r: Buffer; p: Buffer | null }>(
        'SELECT receiver_encrypted AS r, built_payload_encrypted AS p FROM fiscal_documents WHERE id = $1',
        [documentId]
      )
      const { r, p } = current.rows[0] ?? { r: Buffer.alloc(0), p: null }
      const call = (newReceiver: Buffer, oldPayload: Buffer | null, newPayload: Buffer | null) =>
        asRole(DatabaseRoles.WORKER, () =>
          raw.query(
            `SELECT ${FiscalReseal.FUNCTION}($1, $2, $3::bytea, $4::bytea, $5::bytea, $6::bytea)`,
            [ctx.orgA.id, documentId, r, newReceiver, oldPayload, newPayload]
          )
        )
      await expect(call(Buffer.from('junk'), p, p)).rejects.toMatchObject({ code: '23514' })
      // A receiver sealed without data (format 1) is not a seal of these columns any more
      await expect(call(shapedFormat1(), p, p)).rejects.toMatchObject({ code: '23514' })
      await expect(call(shaped(), p, null)).rejects.toMatchObject({ code: '23514' })
      await expect(call(shaped(), null, shaped())).rejects.toMatchObject({ code: '23514' })
    })

    it('swaps nothing when the old bytes are not the ones in the row (compare-and-swap)', async () => {
      const answer = await asRole(DatabaseRoles.WORKER, () =>
        raw.query<{ changed: boolean }>(
          `SELECT ${FiscalReseal.FUNCTION}($1, $2, $3::bytea, $4::bytea, NULL::bytea, NULL::bytea) AS changed`,
          [ctx.orgA.id, documentId, Buffer.from('not the row'), shaped()]
        )
      )
      expect(answer.rows[0]?.changed).toBe(false)
    })

    it('lets the door change the sealed and the masked columns and nothing else, and closes it when the function returns', async () => {
      // As the owner of the function (the only role the door admits), by hand: the sealed columns pass, any other column does not
      await raw.query('BEGIN')
      try {
        await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
        await expect(
          raw.query('UPDATE fiscal_documents SET total_cents = total_cents + 1 WHERE id = $1', [
            documentId
          ])
        ).rejects.toMatchObject({
          message: expect.stringContaining('only the sealed and masked columns') as string
        })
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
      await raw.query('BEGIN')
      try {
        await raw.query(`SELECT set_config('${FiscalReseal.SETTING}', 'on', true)`)
        await expect(
          raw.query("UPDATE fiscal_documents SET status = 'voided' WHERE id = $1", [documentId])
        ).rejects.toMatchObject({
          message: expect.stringContaining('only the sealed and masked columns') as string
        })
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
      // After the function the setting is off: the same transaction cannot go on writing the sealed columns of a decided document
      await raw.query('BEGIN')
      try {
        await raw.query("SELECT set_config('app.organization_ids', $1, true)", [ctx.orgA.id])
        const row = await raw.query<{
          receiver_encrypted: Buffer
          built_payload_encrypted: Buffer | null
        }>(
          'SELECT receiver_encrypted, built_payload_encrypted FROM fiscal_documents WHERE id = $1',
          [documentId]
        )
        const current = row.rows[0]
        const done = await raw.query<{ changed: boolean }>(
          `SELECT ${FiscalReseal.FUNCTION}($1, $2, $3::bytea, $4::bytea, $5::bytea, $5::bytea) AS changed`,
          [
            ctx.orgA.id,
            documentId,
            current?.receiver_encrypted,
            shaped(),
            current?.built_payload_encrypted ?? null
          ]
        )
        expect(done.rows[0]?.changed).toBe(true)
        await expect(raw.query(swapSql, [documentId, Buffer.from('direct')])).rejects.toMatchObject(
          {
            message: expect.stringContaining('immutable') as string
          }
        )
      } finally {
        await raw.query('ROLLBACK').catch(() => undefined)
      }
    })
  })

  it('names the function and the setting as the migration does', async () => {
    const { rows } = await raw.query<{ n: string }>(
      'SELECT proname AS n FROM pg_proc WHERE proname = $1',
      [FiscalReseal.FUNCTION]
    )
    expect(rows).toHaveLength(1)
    const migration = await raw.query<{ src: string }>(
      'SELECT prosrc AS src FROM pg_proc WHERE proname = $1',
      [FiscalReseal.FUNCTION]
    )
    expect(migration.rows[0]?.src).toContain(`'${FiscalReseal.SETTING}'`)
  })

  // Last on purpose: it leaves a value nobody opens, which the cases that count failures must not find
  it('leaves the event that opens with neither key byte for byte as it was, and counts it', async () => {
    const voided = await makeDocument(
      'voided',
      oldCipher,
      { taxId: 'EVENT-LOST-TAX' },
      {
        sealer: stranger,
        content: { event: {}, signature: 'x.y.z' }
      }
    )
    const before = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: voided } })

    const report = await service(rotated()).run(ctx.orgA.id, unit)

    expect(report.failed['key_mismatch']).toBeGreaterThanOrEqual(1)
    const after = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: voided } })
    expect(
      Buffer.from(after.voidEventEncrypted ?? new Uint8Array()).equals(
        Buffer.from(before.voidEventEncrypted ?? new Uint8Array())
      )
    ).toBe(true)
  })
  // The binding of the values of a document to their row (Step 7.3-S18, PR 3-B): the sweep with the switch on and no previous key goes through the
  // same functions of the migration as a rotation, and a value written bound opens only with the data of its own document
  it('with the switch on and no previous key, binds the receiver, the payload and the signed event of a voided document to it, through the guard', async () => {
    const content = { event: { codigoGeneracion: 'BOUND-EVENT' }, signature: 'aaa.bbb.ccc' }
    const COLUMNS = [
      { table: 'fiscal_documents', column: 'receiver_encrypted', nullable: false },
      { table: 'fiscal_documents', column: 'built_payload_encrypted', nullable: true },
      { table: 'fiscal_documents', column: 'void_event_encrypted', nullable: true }
    ]
    const [first, second, third] = COLUMNS
    if (first === undefined || second === undefined || third === undefined)
      throw new Error('columns')
    // The CHECK of the three columns is off only while the document written before the binding exists and the sweep runs; it is validated again after
    // the sweep (a value left in format 1 would fail the VALIDATE: the proof that the sweep brought the columns to format 2)
    await withoutBoundCheck(owner, first, () =>
      withoutBoundCheck(owner, second, () =>
        withoutBoundCheck(owner, third, async () => {
          const voided = await makeDocument(
            'voided',
            newCipher,
            { taxId: 'BOUND-TAX' },
            { sealer: newCipher, content },
            true
          )
          const binder = new CredentialCipher(newKey, undefined, { bindStored: true })

          const report = await service(binder).run(ctx.orgA.id, unit)

          expect(report).toMatchObject({ enabled: true, failed: {}, conflicts: 0 })
          const row = await owner.fiscalDocument.findUniqueOrThrow({ where: { id: voided } })
          const receiverAad = fiscalDocumentReceiverAad(ctx.orgA.id, voided)
          for (const bytes of [
            row.receiverEncrypted,
            row.builtPayloadEncrypted,
            row.voidEventEncrypted
          ]) {
            expect(isBoundSealed(bytes ?? new Uint8Array())).toBe(true)
          }
          expect(binder.open(row.receiverEncrypted, receiverAad)).toMatchObject({
            taxId: 'BOUND-TAX'
          })
          expect(
            binder.open(
              row.builtPayloadEncrypted ?? new Uint8Array(),
              fiscalDocumentPayloadAad(ctx.orgA.id, voided)
            )
          ).toEqual({ payload: { taxId: 'BOUND-TAX' } })
          expect(
            binder.open(
              row.voidEventEncrypted ?? new Uint8Array(),
              fiscalDocumentVoidEventAad(ctx.orgA.id, voided)
            )
          ).toEqual(content)
          // Not by the data of another document, another organization or another column
          expect(() =>
            binder.open(row.receiverEncrypted, fiscalDocumentReceiverAad(ctx.orgA.id, randomUUID()))
          ).toThrow()
          expect(() =>
            binder.open(row.receiverEncrypted, fiscalDocumentReceiverAad(ctx.orgB.id, voided))
          ).toThrow()
          expect(() =>
            binder.open(row.builtPayloadEncrypted ?? new Uint8Array(), receiverAad)
          ).toThrow()
          expect(row.status).toBe('voided')

          // A second sweep finds everything bound and writes nothing
          const again = await service(binder).run(ctx.orgA.id, unit)
          expect(again).toMatchObject({ resealed: 0, failed: {}, conflicts: 0 })
        })
      )
    )
  })
})
