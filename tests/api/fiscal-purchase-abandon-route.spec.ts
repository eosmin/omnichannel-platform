import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { Permissions } from '@platform/core/auth'
import { type OwnerClient } from '@platform/core/database-testing'
import {
  ExcludedSubjectVoidReasons,
  FiscalConflictReasons,
  FiscalConsultState,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalIssueOn,
  FiscalSubmitOutcome
} from '@platform/core/domain'
import { FiscalDocumentsService, FiscalProviderRegistry } from '@platform/fiscal/runtime'
import { SIMULATOR_PROVIDER_ID } from '@platform/fiscal/simulator'

import { actorWithPermissions } from '../helpers/actors'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { type Actor, api } from '../helpers/http'

const OK = 200
const CREATED = 201
const FORBIDDEN = 403
const NOT_FOUND = 404
const CONFLICT = 409
const DAY_MS = 24 * 60 * 60 * 1000
const SELLER = { documentType: '2', documentNumber: '012345678', name: 'Maria Vendedora Perez' }
const CLASSIFICATION = { operationType: '1', expenseClass: '2', sector: '2', costType: '1' }
const ISSUE = {
  address: { department: '06', municipality: '14', complement: 'Calle Privada 77' },
  email: 'vendedora@example.com',
  paymentMethod: 'CASH'
}

interface ErrorBody {
  error: { code: string; metadata?: { reason?: string } }
}

// Giving up an invoice of an excluded subject that the authority refused for good (D16-B), through the route: the window to correct it must be over
// and the provider, asked now, must say it holds no accepted copy. Anything else is a 409 that changes nothing.
describe('Giving up a refused invoice of an excluded subject (the route)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService
  let noManage: Actor

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
    for (const [admin, store] of [
      [ctx.adminA, ctx.storeA],
      [ctx.adminB, ctx.storeB]
    ] as const) {
      const issuer = await api(app, admin, store)
        .put(ApiRoutes.fiscal.issuer)
        .send({
          providerId: SIMULATOR_PROVIDER_ID,
          legalName: 'Abandon Issuer',
          taxId: 'ISSUER-TAX-ID',
          address: { line1: 'Calle 1', city: 'Ciudad' },
          environment: FiscalEnvironment.SANDBOX,
          issueOn: FiscalIssueOn.DELIVERED,
          credentials: { signingKey: 'not-a-real-signing-key-1234567890' }
        })
      expect(issuer.status).toBe(OK)
    }
    noManage = await actorWithPermissions(owner, app, {
      prefix,
      name: `nomanage${randomUUID().slice(0, 6)}`,
      organizationId: ctx.orgA.id,
      storeId: ctx.storeA.id,
      permissions: [Permissions.FISCAL_VIEW]
    })
  })
  afterAll(async () => {
    jest.restoreAllMocks()
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  const provider = () => {
    const found = app.get(FiscalProviderRegistry).find(SIMULATOR_PROVIDER_ID)
    if (found === undefined) throw new Error('the simulator is not registered')
    return found
  }
  const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error
  const abandon = (who: Actor, store: TestContext['storeA'], id: string) =>
    api(app, who, store).post(ApiRoutes.fiscal.documents.abandon(id)).send({})
  const statusOf = async (id: string): Promise<string | undefined> =>
    (await owner.fiscalDocument.findUnique({ where: { id }, select: { status: true } }))?.status

  // A record, its invoice sent and refused by the authority (the simulator is made to refuse it), and the refusal dated `ageMs` ago
  async function refused(ageMs = 3 * DAY_MS): Promise<{ id: string; purchaseId: string }> {
    const made = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.create)
      .send({
        idempotencyKey: `k${randomUUID().replaceAll('-', '')}`,
        purchasedOn: new Date().toISOString().slice(0, 10),
        seller: SELLER,
        ...CLASSIFICATION,
        lines: [{ description: 'transport of goods', kind: 'service', amountCents: 20_000 }]
      })
    expect(made.status).toBe(CREATED)
    const purchaseId = (made.body as { id: string }).id
    const invoice = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.invoice(purchaseId))
      .send(ISSUE)
    expect(invoice.status).toBe(CREATED)
    const id = (invoice.body as { data: { id: string } }).data.id
    jest.spyOn(provider(), 'submit').mockResolvedValueOnce({
      outcome: FiscalSubmitOutcome.REJECTED,
      reason: 'schema_invalid'
    })
    await documents.submit(ctx.orgA.id, id)
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
    jest.restoreAllMocks()
    await owner.fiscalDocument.update({
      where: { id },
      data: { rejectedAt: new Date(Date.now() - ageMs) }
    })
    return { id, purchaseId }
  }
  const consultAnswers = (answer: unknown) =>
    jest.spyOn(provider(), 'consult').mockResolvedValue(answer as never)

  it.each([
    [FiscalConsultState.REJECTED, { state: FiscalConsultState.REJECTED, reason: 'schema_invalid' }],
    [FiscalConsultState.NOT_FOUND, { state: FiscalConsultState.NOT_FOUND }]
  ])(
    'gives it up when the window is over and the authority answers %s, with the evidence and no seller in the audit row',
    async (state, answer) => {
      const { id } = await refused()
      const consult = consultAnswers(answer)
      const done = await abandon(ctx.adminA, ctx.storeA, id)
      expect(done.status).toBe(OK)
      expect(consult).toHaveBeenCalledTimes(1)
      expect(await statusOf(id)).toBe(FiscalDocumentStatus.ABANDONED)
      const evidence = await owner.fiscalDocumentAbandonment.findMany({ where: { documentId: id } })
      expect(evidence).toHaveLength(1)
      expect(evidence[0]).toMatchObject({ consultState: state, decidedBy: ctx.adminA.id })
      expect(evidence[0]?.evidenceDigest).toMatch(/^[0-9a-f]{64}$/u)
      const [entry] = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_DOCUMENT_ABANDONED,
        resourceId: id
      })
      const trail = JSON.stringify(entry)
      for (const secret of [SELLER.name, SELLER.documentNumber]) {
        expect(trail).not.toContain(secret)
      }
      // The same request again finds nothing to give up
      expect((await abandon(ctx.adminA, ctx.storeA, id)).status).toBe(CONFLICT)
    }
  )

  it('frees the record: it is voided, and a new invoice is made, once the invoice is given up', async () => {
    const first = await refused()
    consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    expect((await abandon(ctx.adminA, ctx.storeA, first.id)).status).toBe(OK)
    const again = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.invoice(first.purchaseId))
      .send(ISSUE)
    expect(again.status).toBe(CREATED)
    const second = await refused()
    consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    expect((await abandon(ctx.adminA, ctx.storeA, second.id)).status).toBe(OK)
    const voided = await api(app, ctx.adminA, ctx.storeA)
      .post(ApiRoutes.excludedSubjectPurchases.void(second.purchaseId))
      .send({ reason: ExcludedSubjectVoidReasons.CORRECTION })
    expect(voided.status).toBe(OK)
  })

  it('answers 409 and changes nothing when the authority holds the invoice as accepted', async () => {
    const { id } = await refused()
    consultAnswers({ state: FiscalConsultState.ACCEPTED, externalNumber: 'X-1' })
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_AUTHORITY_HAS_IT)
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
    expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(0)
  })

  it.each([
    ['does not know it', { state: FiscalConsultState.UNKNOWN }],
    ['gives no answer', null]
  ])('answers 409 and changes nothing when the authority %s', async (_name, answer) => {
    const { id } = await refused()
    consultAnswers(answer)
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_NOT_DEFINITIVE)
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
  })

  it('answers 409 without asking the authority while the time to correct the invoice is open', async () => {
    const { id } = await refused(60 * 1000)
    const consult = consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_WINDOW_OPEN)
    expect(consult).not.toHaveBeenCalled()
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
  })

  it('answers 409 for a refusal that was not the authority’s (no moment of refusal) and for an invoice that is not refused', async () => {
    const own = await refused()
    await owner.fiscalDocument.update({ where: { id: own.id }, data: { rejectedAt: null } })
    const consult = consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    const refusal = await abandon(ctx.adminA, ctx.storeA, own.id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(
      FiscalConflictReasons.ABANDON_NOT_REFUSED_BY_AUTHORITY
    )
    const queued = await refused()
    await owner.fiscalDocument.update({
      where: { id: queued.id },
      data: { status: FiscalDocumentStatus.QUEUED, rejectedAt: null }
    })
    expect((await abandon(ctx.adminA, ctx.storeA, queued.id)).status).toBe(CONFLICT)
    expect(consult).not.toHaveBeenCalled()
  })

  it('answers 409 without asking the authority for an invoice that is kept in a contingency', async () => {
    const { id } = await refused()
    await owner.$executeRaw`
      INSERT INTO fiscal_contingencies (id, organization_id, provider_id, environment, status, origin, reason, event_code, started_at, ended_at, reported_at, window_ends_at, updated_at)
      VALUES ('abandon-route-c', ${ctx.orgA.id}, 'simulator', 'sandbox', 'reported', 'user', 'r', ${`abandon-route-${randomUUID()}`}, now(), now(), now(), now(), now())`
    await owner.$executeRaw`UPDATE fiscal_documents SET contingency_id = 'abandon-route-c' WHERE id = ${id}`
    const consult = consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_NOT_DEFINITIVE)
    expect(consult).not.toHaveBeenCalled()
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
  })

  it('answers 409 and changes nothing when the invoice was sent again while the authority was asked', async () => {
    const { id } = await refused()
    jest.spyOn(provider(), 'consult').mockImplementation(async () => {
      await owner.fiscalDocument.update({
        where: { id },
        data: {
          status: FiscalDocumentStatus.QUEUED,
          rejectedAt: null,
          submission: { increment: 1 }
        }
      })
      return { state: FiscalConsultState.NOT_FOUND }
    })
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_NOT_DEFINITIVE)
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.QUEUED)
    expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(0)
  })

  it('answers that the time is still open when the clock of the database says so after the authority answered', async () => {
    const { id } = await refused()
    jest.spyOn(provider(), 'consult').mockImplementation(async () => {
      await owner.fiscalDocument.update({ where: { id }, data: { rejectedAt: new Date() } })
      return { state: FiscalConsultState.NOT_FOUND }
    })
    const refusal = await abandon(ctx.adminA, ctx.storeA, id)
    expect(refusal.status).toBe(CONFLICT)
    expect(errorOf(refusal).metadata?.reason).toBe(FiscalConflictReasons.ABANDON_WINDOW_OPEN)
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
    expect(await owner.fiscalDocumentAbandonment.count({ where: { documentId: id } })).toBe(0)
  })

  it('is for the people who manage the fiscal documents, and another organization does not see the invoice', async () => {
    const { id } = await refused()
    const consult = consultAnswers({ state: FiscalConsultState.NOT_FOUND })
    expect((await abandon(noManage, ctx.storeA, id)).status).toBe(FORBIDDEN)
    expect((await abandon(ctx.adminB, ctx.storeB, id)).status).toBe(NOT_FOUND)
    expect(consult).not.toHaveBeenCalled()
    expect(await statusOf(id)).toBe(FiscalDocumentStatus.REJECTED)
  })
})
