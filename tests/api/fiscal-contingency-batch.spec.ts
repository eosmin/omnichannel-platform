import type { INestApplication } from '@nestjs/common'
import { EventEmitter2 } from '@nestjs/event-emitter'
import pg from 'pg'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import {
  FiscalBatchConsultState,
  FiscalConsultState,
  FiscalContingencyAlertKind,
  FiscalRejectionReasons,
  FiscalBatchLimits,
  FiscalBatchSendOutcome,
  FiscalBatchStatus,
  FiscalContingencyLimits,
  FiscalContingencyReportOutcome,
  FiscalContingencyStatus,
  FiscalDeferOutcome,
  FiscalDocumentStatus,
  FiscalEnvironment,
  FiscalLimits,
  FiscalIssueOn,
  FiscalSubmitOutcome,
  OrderStatus
} from '@platform/core/domain'
import { Events } from '@platform/core/events'
import { JobNames, processFiscalBatchJobId, QueueNames } from '@platform/core/queues'
import {
  FISCAL_PROVIDERS,
  FiscalBatchService,
  FiscalContingencyService,
  FiscalDocumentsService
} from '@platform/fiscal/runtime'
import type {
  BuiltDocument,
  ConsultResult,
  FiscalBatchConsultResult,
  FiscalBatchRequest,
  FiscalBatchSendResult,
  FiscalDocumentProvider
} from '@platform/fiscal/sdk'
import { simulatorProvider } from '@platform/fiscal/simulator'

import { createOrder } from '../builders'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'
import { queueOf } from '../helpers/queue'

const OK = 200
const HOUR_MS = 3_600_000
const PROVIDER_ID = 'batch-test'
const AUTHORITY_DOWN = 'authority_down'
const RESPONSIBLE = { name: 'Ana Pérez', idType: 'dui', idNumber: '012345678' }

// What the authority under test does, set by each case: how many documents a lot holds, how many lots a contingency may send, and what it
// answers to the send and to the questions about a lot
const control = {
  perBatch: 2,
  maxBatches: 400,
  // The instant the authority "took" the event: now, or a time in the past for the case of a window already closed
  eventTakenAgoMs: 0,
  send: { outcome: FiscalBatchSendOutcome.UNAVAILABLE } as FiscalBatchSendResult,
  consult: (_code: string, _request: FiscalBatchRequest): FiscalBatchConsultResult => ({
    state: FiscalBatchConsultState.UNAVAILABLE
  })
}
// What the authority answers when a document is asked about by itself (the last question before a lot is given up): null is the simulator's own
// answer, a function says what it holds of each document, in the order of the lot, and one that throws is an authority that is down
const asked: {
  consultOne: ((index: number, built: BuiltDocument) => ConsultResult) | null
  calls: number
  // For calls that overlap: the answer is chosen by the index of the document in its lot (read from the idempotency key of the question, so two
  // callers that ask at once do not share a counter), and `before` holds the question until the case lets it through
  byIndex: {
    before: (index: number) => Promise<void>
    answer: (index: number) => ConsultResult
  } | null
} = {
  consultOne: null,
  calls: 0,
  byIndex: null
}
const sent: FiscalBatchRequest[] = []
const oneByOne: string[] = []
const alerts: {
  organizationId: string
  contingencyId: string
  kind: FiscalContingencyAlertKind
}[] = []

// The simulator with a deferred model that sends its documents in lots
function batchProvider(): FiscalDocumentProvider {
  const base = simulatorProvider()
  return {
    id: PROVIDER_ID,
    countryCode: base.countryCode,
    manifest: {
      ...base.manifest,
      // This copy builds and sends no return event, so it declares none
      returnEvent: undefined,
      get contingencyMode() {
        return {
          reasons: [AUTHORITY_DOWN],
          authorityDownReason: AUTHORITY_DOWN,
          transmitWithinHours: 72,
          maxDocumentsPerEvent: 100,
          requiresResponsible: true,
          batch: {
            maxDocumentsPerBatch: control.perBatch,
            maxBatchesPerContingency: control.maxBatches
          }
        }
      }
    },
    validateIssuer: (issuer, credentials) => base.validateIssuer(issuer, credentials),
    validateReceiver: receiver => base.validateReceiver(receiver),
    resolveDocumentType: input => base.resolveDocumentType(input),
    build: input => base.build(input),
    submit: (built, ctx) => {
      oneByOne.push(built.documentType)
      return base.submit(built, ctx)
    },
    consult: (built, ctx) => {
      const overlapping = asked.byIndex
      if (overlapping !== null) {
        const index = Number(ctx.idempotencyKey.split(':').pop())
        if (!Number.isInteger(index)) {
          return Promise.reject(new Error('the question carries no index of a document'))
        }
        return overlapping.before(index).then(() => overlapping.answer(index))
      }
      if (asked.consultOne === null) return base.consult(built, ctx)
      const index = asked.calls
      asked.calls += 1
      try {
        return Promise.resolve(asked.consultOne(index, built))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('authority down'))
      }
    },
    void: (doc, reason) => base.void(doc, reason),
    deferDocument: () =>
      Promise.resolve({
        outcome: FiscalDeferOutcome.DEFERRED as const,
        providerData: { signed: 'signed' }
      }),
    reportContingency: () =>
      Promise.resolve({
        outcome: FiscalContingencyReportOutcome.ACCEPTED as const,
        receivedAt: new Date(Date.now() - control.eventTakenAgoMs).toISOString()
      }),
    submitBatch: request => {
      sent.push(request)
      return Promise.resolve(control.send)
    },
    consultBatch: (code, request) => Promise.resolve(control.consult(code, request))
  }
}

describe('The contingency sent in lots (D16)', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let documents: FiscalDocumentsService
  let contingencies: FiscalContingencyService
  let batches: FiscalBatchService
  let emitter: EventEmitter2

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp([], builder =>
      builder.overrideProvider(FISCAL_PROVIDERS).useValue([simulatorProvider(), batchProvider()])
    )
    ctx = await seedTestContext(owner, app, prefix)
    documents = app.get(FiscalDocumentsService)
    contingencies = app.get(FiscalContingencyService)
    batches = app.get(FiscalBatchService)
    emitter = app.get(EventEmitter2)
    emitter.on(Events.FISCAL_CONTINGENCY_ALERT, payload => {
      alerts.push(payload as (typeof alerts)[number])
    })
  })
  afterAll(async () => {
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })
  beforeEach(() => {
    control.perBatch = 2
    control.maxBatches = 400
    control.eventTakenAgoMs = 0
    control.send = { outcome: FiscalBatchSendOutcome.UNAVAILABLE }
    control.consult = () => ({ state: FiscalBatchConsultState.UNAVAILABLE })
    sent.length = 0
    oneByOne.length = 0
    asked.consultOne = null
    asked.calls = 0
    asked.byIndex = null
    alerts.length = 0
  })

  const asAdminA = () => api(app, ctx.adminA, ctx.storeA)
  const jobs = () => queueOf(app, QueueNames.HEAVY_PROCESSING).jobs
  const stepJobs = () => jobs().filter(job => job.name === JobNames.PROCESS_FISCAL_BATCH)
  const row = (id: string) => owner.fiscalDocument.findUniqueOrThrow({ where: { id } })
  const lotRow = (id: string) => owner.fiscalContingencyBatch.findUniqueOrThrow({ where: { id } })
  const lotsOf = (contingencyId: string) =>
    owner.fiscalContingencyBatch.findMany({
      where: { contingencyId },
      orderBy: { sequence: 'asc' }
    })

  async function putIssuer(): Promise<void> {
    const put = await asAdminA()
      .put(ApiRoutes.fiscal.issuer)
      .send({
        providerId: PROVIDER_ID,
        legalName: 'Batch Issuer',
        taxId: 'ISSUER-TAX-ID',
        address: { line1: 'Calle 1', city: 'Ciudad' },
        environment: FiscalEnvironment.SANDBOX,
        issueOn: FiscalIssueOn.DELIVERED,
        credentials: { signingKey: 'not-a-real-signing-key-1234567890' }
      })
    expect(put.status).toBe(OK)
  }

  // A sale delivered in store A: the listener makes its document
  async function sale(): Promise<string> {
    const made = await createOrder(owner, { storeId: ctx.storeA.id })
    await owner.orderItem.update({
      where: { id: made.itemId },
      data: {
        quantity: 2,
        unitPriceCents: 1130,
        taxTreatment: 'taxed',
        taxRateBps: 1300,
        taxCents: 260
      }
    })
    const order = await owner.order.update({
      where: { id: made.id },
      data: {
        status: OrderStatus.DELIVERED,
        subtotalCents: 2260,
        shippingCents: 565,
        totalCents: 2825,
        taxCents: 325,
        pricesIncludeTax: true,
        deliveredAt: new Date()
      },
      select: { id: true, storeId: true, orderNumber: true }
    })
    await emitter.emitAsync(Events.ORDER_STATUS_CHANGED, {
      storeId: order.storeId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      actor: { type: 'system', id: null },
      from: OrderStatus.SHIPPED,
      to: OrderStatus.DELIVERED,
      notifyCustomer: false
    })
    const document = await owner.fiscalDocument.findFirstOrThrow({
      where: { orderId: order.id, organizationId: ctx.orgA.id },
      select: { id: true }
    })
    return document.id
  }

  // A contingency of the issuer with `count` documents kept in it, ended, and its event reported: what the release has to cut into lots
  async function reportedWith(
    count: number
  ): Promise<{ id: string; documentIds: string[]; released: ReturnType<typeof jobs> }> {
    await putIssuer()
    const opened = await asAdminA()
      .post(ApiRoutes.fiscal.contingency.current)
      .send({ reason: AUTHORITY_DOWN })
    const id = (opened.body as { data: { id: string } }).data.id
    const documentIds: string[] = []
    for (let n = 0; n < count; n += 1) {
      const documentId = await sale()
      await documents.submit(ctx.orgA.id, documentId)
      documentIds.push(documentId)
    }
    const ended = await asAdminA()
      .post(ApiRoutes.fiscal.contingency.end)
      .send({ responsible: RESPONSIBLE })
    expect(ended.status).toBe(OK)
    const from = jobs().length
    expect(await contingencies.report(ctx.orgA.id, id)).toBe('reported')
    return { id, documentIds, released: jobs().slice(from) }
  }

  describe('the release of a reported contingency', () => {
    let contingencyId = ''
    let documentIds: string[] = []

    it('cuts the held documents into lots of the size the authority takes, in the order they were made, and queues a job for each lot and none for a document', async () => {
      const made = await reportedWith(5)
      contingencyId = made.id
      documentIds = made.documentIds
      const lots = await lotsOf(contingencyId)
      // 5 documents, 2 a lot: 2, 2 and 1 (a lot is never more than the authority takes, and the last holds what is left)
      expect(lots.map(lot => [lot.sequence, lot.documentCount])).toEqual([
        [1, 2],
        [2, 2],
        [3, 1]
      ])
      const held = await owner.fiscalDocument.findMany({
        where: { contingencyId },
        orderBy: { sequenceNumber: 'asc' },
        select: { id: true, batchId: true }
      })
      expect(held.map(doc => doc.id)).toEqual(documentIds)
      expect(held.map(doc => doc.batchId)).toEqual([
        lots[0]?.id,
        lots[0]?.id,
        lots[1]?.id,
        lots[1]?.id,
        lots[2]?.id
      ])
      const queued = made.released
      expect(queued.filter(job => job.name === JobNames.SUBMIT_FISCAL_DOCUMENT)).toHaveLength(0)
      const steps = queued.filter(job => job.name === JobNames.PROCESS_FISCAL_BATCH)
      expect(steps.map(job => job.opts?.jobId).sort()).toEqual(
        lots.map(lot => processFiscalBatchJobId(lot.id, 0)).sort()
      )
      for (const job of steps) {
        expect(job.opts).toMatchObject({
          attempts: FiscalContingencyLimits.RELEASED_MAX_ATTEMPTS,
          backoff: { type: 'fixed', delay: FiscalContingencyLimits.REPORT_RETRY_DELAY_MS }
        })
      }
      expect(lots.map(lot => lot.status)).toEqual(lots.map(() => String(FiscalBatchStatus.PENDING)))
    })

    it('makes the lots once: a second release finds them and cuts nothing again', async () => {
      const before = (await lotsOf(contingencyId)).map(lot => lot.id)
      expect(await contingencies.report(ctx.orgA.id, contingencyId)).toBe('nothing')
      expect((await lotsOf(contingencyId)).map(lot => lot.id)).toEqual(before)
    })

    it('does not send a document of a lot alone: it asks the lot for its next step instead', async () => {
      const before = stepJobs().length
      await documents.submit(ctx.orgA.id, documentIds[0] as string)
      expect(oneByOne).toHaveLength(0)
      expect((await row(documentIds[0] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
      const asked = stepJobs().slice(before)
      expect(asked).toHaveLength(1)
      const [first] = await lotsOf(contingencyId)
      expect(asked[0]?.data).toEqual({ organizationId: ctx.orgA.id, batchId: first?.id })
    })

    it('sends a lot with its own send id, again with the same id when the authority did not answer, and keeps the code it gives', async () => {
      const [first] = await lotsOf(contingencyId)
      if (first === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.UNAVAILABLE }
      await expect(batches.process(ctx.orgA.id, first.id)).rejects.toThrow(/did not answer/)
      const failed = await lotRow(first.id)
      expect(failed).toMatchObject({
        status: FiscalBatchStatus.PENDING,
        sendAttempts: 1,
        lastError: 'provider_unavailable',
        batchCode: null
      })
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-LOT-1' }
      const before = stepJobs().length
      await batches.process(ctx.orgA.id, first.id)
      // The same identifier on both attempts, and the documents as the lot holds them, in order
      expect(sent).toHaveLength(2)
      expect(sent.map(request => request.sendId)).toEqual([first.sendId, first.sendId])
      expect(sent[1]?.documents).toHaveLength(2)
      const received = await lotRow(first.id)
      expect(received).toMatchObject({
        status: FiscalBatchStatus.RECEIVED,
        batchCode: 'CODE-LOT-1',
        sendAttempts: 2,
        lastError: null
      })
      expect(received.sentAt).not.toBeNull()
      // The question comes soon, as a job of the next step
      const next = stepJobs().slice(before)
      expect(next).toHaveLength(1)
      expect(next[0]?.opts).toMatchObject({
        jobId: processFiscalBatchJobId(first.id, 2),
        delay: FiscalBatchLimits.CONSULT_DELAY_MS
      })
    })

    it('refuses a lot as a whole with a code of the authority and keeps asking, never with free text', async () => {
      const lots = await lotsOf(contingencyId)
      const second = lots[1]
      if (second === undefined) throw new Error('no lot')
      control.send = {
        outcome: FiscalBatchSendOutcome.REJECTED,
        reason: 'El receptor Ana Pérez con NIT 0614-010101-101-1 no es válido'
      }
      await expect(batches.process(ctx.orgA.id, second.id)).rejects.toThrow(/refused/)
      const refused = await lotRow(second.id)
      expect(refused.status).toBe(FiscalBatchStatus.PENDING)
      expect(refused.lastError).toBe('lot_refused')
      control.send = { outcome: FiscalBatchSendOutcome.REJECTED, reason: '094' }
      await expect(batches.process(ctx.orgA.id, second.id)).rejects.toThrow(/refused/)
      expect((await lotRow(second.id)).lastError).toBe('094')
    })

    it('waits while the authority has not finished, then gives each document its verdict: accepted with what the authority gave, refused with its code', async () => {
      const [first] = await lotsOf(contingencyId)
      if (first === undefined) throw new Error('no lot')
      control.consult = () => ({ state: FiscalBatchConsultState.PENDING })
      const before = stepJobs().length
      await batches.process(ctx.orgA.id, first.id)
      expect((await lotRow(first.id)).consultAttempts).toBe(1)
      expect(stepJobs().slice(before)[0]?.opts?.delay).toBe(FiscalBatchLimits.CONSULT_DELAY_MS)
      // The lot is asked about with the code and the same documents, in the same order
      control.consult = (code, request) => {
        expect(code).toBe('CODE-LOT-1')
        expect(request.sendId).toBe(first.sendId)
        expect(request.documents).toHaveLength(2)
        return {
          state: FiscalBatchConsultState.DONE,
          verdicts: [
            {
              index: 1,
              outcome: FiscalSubmitOutcome.REJECTED,
              reason: '802',
              response: { codigoMsg: '802' }
            },
            {
              index: 0,
              outcome: FiscalSubmitOutcome.ACCEPTED,
              externalNumber: 'EXT-LOT-1',
              providerData: { seal: 'SEAL-1' }
            }
          ]
        }
      }
      await batches.process(ctx.orgA.id, first.id)
      const [accepted, refused] = await Promise.all(
        [documentIds[0], documentIds[1]].map(id => row(id as string))
      )
      expect(accepted).toMatchObject({
        status: FiscalDocumentStatus.ACCEPTED,
        externalNumber: 'EXT-LOT-1',
        batchId: first.id
      })
      expect(accepted?.providerData).toEqual({ seal: 'SEAL-1' })
      expect(refused).toMatchObject({
        status: FiscalDocumentStatus.REJECTED,
        rejectionReason: '802'
      })
      // A refusal of the authority starts the same 24 hours to correct it as for a document sent alone
      expect(refused?.rejectedAt).not.toBeNull()
      const done = await lotRow(first.id)
      expect(done.status).toBe(FiscalBatchStatus.PROCESSED)
      expect(done.processedAt).not.toBeNull()
      // A finished lot asks nothing more
      const quiet = stepJobs().length
      await batches.process(ctx.orgA.id, first.id)
      expect(stepJobs()).toHaveLength(quiet)
    })

    it('keeps asking for a lot the authority finished without a verdict for every document, and finishes it when it has them', async () => {
      const lots = await lotsOf(contingencyId)
      const second = lots[1]
      if (second === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-LOT-2' }
      await batches.process(ctx.orgA.id, second.id)
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-LOT-2A' }
        ]
      })
      const before = stepJobs().length
      await batches.process(ctx.orgA.id, second.id)
      const waiting = await lotRow(second.id)
      expect(waiting).toMatchObject({
        status: FiscalBatchStatus.RECEIVED,
        lastError: 'no_verdict'
      })
      expect((await row(documentIds[2] as string)).status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect((await row(documentIds[3] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
      expect(stepJobs().length).toBe(before + 1)
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-LOT-2A' },
          { index: 1, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-LOT-2B' }
        ]
      })
      await batches.process(ctx.orgA.id, second.id)
      expect((await lotRow(second.id)).status).toBe(FiscalBatchStatus.PROCESSED)
      expect((await row(documentIds[3] as string)).externalNumber).toBe('EXT-LOT-2B')
      // The document accepted by the first answer was not decided twice
      expect((await row(documentIds[2] as string)).externalNumber).toBe('EXT-LOT-2A')
    })

    it('does not believe verdicts that are not the lot: a place twice or outside it decides nothing', async () => {
      const third = (await lotsOf(contingencyId))[2]
      if (third === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-LOT-3' }
      await batches.process(ctx.orgA.id, third.id)
      for (const verdicts of [
        [
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED as const, externalNumber: 'X' },
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED as const, externalNumber: 'Y' }
        ],
        [{ index: 1, outcome: FiscalSubmitOutcome.ACCEPTED as const, externalNumber: 'X' }],
        [{ index: -1, outcome: FiscalSubmitOutcome.ACCEPTED as const, externalNumber: 'X' }]
      ]) {
        control.consult = () => ({ state: FiscalBatchConsultState.DONE, verdicts })
        await expect(batches.process(ctx.orgA.id, third.id)).rejects.toThrow(/not the lot/)
      }
      expect((await row(documentIds[4] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
      expect((await lotRow(third.id)).lastError).toBe('provider_answer_invalid')
    })

    it('takes back a document stranded in flight when its lease is over, and does not finish the lot while a claim is fresh', async () => {
      const third = (await lotsOf(contingencyId))[2]
      if (third === undefined) throw new Error('no lot')
      const stranded = documentIds[4] as string
      await owner.fiscalDocument.update({
        where: { id: stranded },
        data: { status: FiscalDocumentStatus.SUBMITTED, claimToken: 'stranded-claim' }
      })
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [{ index: 0, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-S' }]
      })
      // The claim is fresh: another step may be deciding it, so nothing is taken and the lot is not finished
      await batches.process(ctx.orgA.id, third.id)
      expect((await row(stranded)).status).toBe(FiscalDocumentStatus.SUBMITTED)
      expect((await lotRow(third.id)).status).toBe(FiscalBatchStatus.RECEIVED)
      // Alone it is never sent: the lot is asked instead
      oneByOne.length = 0
      await owner.$executeRaw`UPDATE fiscal_documents SET updated_at = now() - interval '1 hour' WHERE id = ${stranded}`
      await documents.submit(ctx.orgA.id, stranded)
      expect(oneByOne).toHaveLength(0)
      // The lease is over: the verdict takes the document over and the lot is finished
      await batches.process(ctx.orgA.id, third.id)
      expect(await row(stranded)).toMatchObject({
        status: FiscalDocumentStatus.ACCEPTED,
        externalNumber: 'EXT-S'
      })
      expect((await lotRow(third.id)).status).toBe(FiscalBatchStatus.PROCESSED)
    })
  })

  describe('a refused document, a stranded one and a lot that spends its questions', () => {
    it('lets a document the authority refused in a finished lot be made again, and sends it alone then', async () => {
      const made = await reportedWith(2)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-R' }
      await batches.process(ctx.orgA.id, lot.id)
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-R0' },
          { index: 1, outcome: FiscalSubmitOutcome.REJECTED, reason: '802' }
        ]
      })
      await batches.process(ctx.orgA.id, lot.id)
      expect((await lotRow(lot.id)).status).toBe(FiscalBatchStatus.PROCESSED)
      const refusedId = made.documentIds[1] as string
      expect((await row(refusedId)).status).toBe(FiscalDocumentStatus.REJECTED)
      const retried = await asAdminA().post(ApiRoutes.fiscal.documents.retry(refusedId)).send({})
      expect(retried.status).toBe(OK)
      // It leaves the contingency and keeps the lot it was sent in; it goes out as any other document
      expect(await row(refusedId)).toMatchObject({
        status: FiscalDocumentStatus.QUEUED,
        contingencyId: null,
        batchId: lot.id
      })
      oneByOne.length = 0
      await documents.submit(ctx.orgA.id, refusedId)
      expect(oneByOne).toHaveLength(1)
    })

    it('does not let a document refused in a lot that is not finished be made again', async () => {
      const made = await reportedWith(2)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-N' }
      await batches.process(ctx.orgA.id, lot.id)
      // One refused and one with no verdict yet: the lot is not finished
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [{ index: 1, outcome: FiscalSubmitOutcome.REJECTED, reason: '802' }]
      })
      await batches.process(ctx.orgA.id, lot.id)
      expect((await lotRow(lot.id)).status).toBe(FiscalBatchStatus.RECEIVED)
      const retried = await asAdminA()
        .post(ApiRoutes.fiscal.documents.retry(made.documentIds[1] as string))
        .send({})
      expect(retried.status).toBe(409)
      expect(
        (retried.body as { error?: { metadata?: { reason?: string } } }).error?.metadata
      ).toMatchObject({
        reason: 'batch_not_finished'
      })
      expect((await row(made.documentIds[1] as string)).contingencyId).not.toBeNull()
    })

    it('does not count a question the authority did not answer, and spends the questions it answers; at the last the lot says so and the nightly check starts again', async () => {
      const made = await reportedWith(1)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-C' }
      await batches.process(ctx.orgA.id, lot.id)
      control.consult = () => ({ state: FiscalBatchConsultState.UNAVAILABLE })
      await expect(batches.process(ctx.orgA.id, lot.id)).rejects.toThrow(/did not answer/)
      expect((await lotRow(lot.id)).consultAttempts).toBe(0)
      let asked = 0
      control.consult = () => {
        asked += 1
        return { state: FiscalBatchConsultState.PENDING }
      }
      await batches.process(ctx.orgA.id, lot.id)
      // A good answer after a bad one: the lot is healthy again, and the question counts
      expect(await lotRow(lot.id)).toMatchObject({ consultAttempts: 1, lastError: null })
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: { consultAttempts: FiscalBatchLimits.CONSULT_MAX_ATTEMPTS }
      })
      asked = 0
      await batches.process(ctx.orgA.id, lot.id)
      expect(asked).toBe(0)
      expect((await lotRow(lot.id)).lastError).toBe('no_verdict')
      // The nightly check, through a document of the lot, gives it the questions again
      const before = stepJobs().length
      // A lot asked about a moment ago has its next question waiting: a stalled document does not ask out of turn
      await contingencies.askBatch(ctx.orgA.id, lot.id)
      expect(stepJobs()).toHaveLength(before)
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: { consultedAt: new Date(Date.now() - 3_600_000) }
      })
      await contingencies.askBatch(ctx.orgA.id, lot.id)
      expect((await lotRow(lot.id)).consultAttempts).toBe(0)
      expect(stepJobs()).toHaveLength(before + 1)
    })
  })

  describe('a contingency whose window to send is over, and one that needs more lots than the authority takes', () => {
    it('sends nothing after the window, counted from the seal of the event', async () => {
      // The authority took the event 80 hours ago: the 72 hours are over
      control.eventTakenAgoMs = 80 * HOUR_MS
      const made = await reportedWith(1)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'LATE' }
      await batches.process(ctx.orgA.id, lot.id)
      expect(sent).toHaveLength(0)
      expect(await lotRow(lot.id)).toMatchObject({
        status: FiscalBatchStatus.PENDING,
        lastError: 'window_closed',
        batchCode: null
      })
    })

    it('does not cut a lot the authority cannot take', async () => {
      control.perBatch = 1
      control.maxBatches = 2
      await putIssuer()
      const opened = await asAdminA()
        .post(ApiRoutes.fiscal.contingency.current)
        .send({ reason: AUTHORITY_DOWN })
      const id = (opened.body as { data: { id: string } }).data.id
      for (let n = 0; n < 3; n += 1) await documents.submit(ctx.orgA.id, await sale())
      await asAdminA().post(ApiRoutes.fiscal.contingency.end).send({ responsible: RESPONSIBLE })
      await expect(contingencies.report(ctx.orgA.id, id)).rejects.toThrow(/more lots/)
      expect(await lotsOf(id)).toHaveLength(0)
      expect((await owner.fiscalContingency.findUniqueOrThrow({ where: { id } })).status).toBe(
        FiscalContingencyStatus.REPORTED
      )
    })
  })

  // A lot given up as an incident (D16-B): the authority is asked a last time, what it holds is accepted and never refused, the rest is refused with a
  // way out, and nothing changes when the authority cannot be asked.
  describe('a lot a person gives up', () => {
    const ACCEPTED_BY_AUTHORITY = (index: number): ConsultResult => ({
      state: FiscalConsultState.ACCEPTED,
      externalNumber: `HELD-${index}`
    })
    // The lot's last step ran long ago: the quiet time of a lot given up is over
    const age = (lotId: string) =>
      owner.fiscalContingencyBatch.update({
        where: { id: lotId },
        data: { updatedAt: new Date(Date.now() - 3_600_000) }
      })
    // A lot of two documents whose window is over (the authority took the event 80 hours ago) and that was never sent
    async function pendingPastWindow() {
      control.eventTakenAgoMs = 80 * HOUR_MS
      const made = await reportedWith(2)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      await age(lot.id)
      return { made, lot }
    }
    const give = (lotId: string) =>
      asAdminA().post(ApiRoutes.fiscal.contingency.batchAbandon(lotId)).send({})
    const reasonOf = (body: unknown) =>
      (body as { error?: { metadata?: { reason?: string } } }).error?.metadata?.reason

    it('accepts what the authority holds and refuses the rest with a way out: the send answer was lost, so the document it took is never refused', async () => {
      const { made, lot } = await pendingPastWindow()
      asked.consultOne = index =>
        index === 0 ? ACCEPTED_BY_AUTHORITY(index) : { state: FiscalConsultState.NOT_FOUND }
      const answer = await give(lot.id)
      expect(answer.status).toBe(OK)
      const report = (answer.body as { data: { status: string; counts: Record<string, number> } })
        .data
      expect(report.status).toBe(FiscalBatchStatus.ABANDONED)
      expect(report.counts).toEqual({ accepted: 1, refusedByAuthority: 0, abandoned: 1, held: 0 })
      const held = await row(made.documentIds[0] as string)
      expect(held.status).toBe(FiscalDocumentStatus.ACCEPTED)
      expect(held.externalNumber).toBe('HELD-0')
      const refused = await row(made.documentIds[1] as string)
      expect(refused).toMatchObject({
        status: FiscalDocumentStatus.REJECTED,
        rejectionReason: FiscalRejectionReasons.BATCH_ABANDONED,
        claimToken: null,
        submission: 2,
        attempts: 0
      })
      expect(refused.rejectedAt).not.toBeNull()
      expect(await lotRow(lot.id)).toMatchObject({
        status: FiscalBatchStatus.ABANDONED,
        abandonReason: 'window_over'
      })
      expect((await lotRow(lot.id)).abandonedAt).not.toBeNull()
      // Told once, and kept in the audit trail with what was decided
      expect(
        alerts.filter(alert => alert.kind === FiscalContingencyAlertKind.BATCH_ABANDONED)
      ).toEqual([
        {
          organizationId: ctx.orgA.id,
          contingencyId: made.id,
          kind: FiscalContingencyAlertKind.BATCH_ABANDONED
        }
      ])
      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.FISCAL_BATCH_ABANDONED,
        resourceId: made.id
      })
      expect(entries).toHaveLength(1)
      expect(entries[0]?.metadata).toMatchObject({
        batchId: lot.id,
        decidedByAuthority: 1,
        refused: 1
      })
    })

    it('makes the refused document again: it leaves the contingency and goes out alone, as any other document', async () => {
      const { made, lot } = await pendingPastWindow()
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      expect((await give(lot.id)).status).toBe(OK)
      const refusedId = made.documentIds[0] as string
      const retried = await asAdminA().post(ApiRoutes.fiscal.documents.retry(refusedId)).send({})
      expect(retried.status).toBe(OK)
      expect(await row(refusedId)).toMatchObject({
        status: FiscalDocumentStatus.QUEUED,
        contingencyId: null,
        rejectionReason: null
      })
      oneByOne.length = 0
      await documents.submit(ctx.orgA.id, refusedId)
      expect(oneByOne).toHaveLength(1)
    })

    it('asks the lot by its code first and applies its verdicts: a document it decided is accepted, one it did not is asked about alone', async () => {
      control.eventTakenAgoMs = 80 * HOUR_MS
      const made = await reportedWith(2)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      // The lot was received by the authority (its window to send is over) and has no verdict
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-GIVE-UP',
          sentAt: new Date(Date.now() - 7_200_000),
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [
          { index: 0, outcome: FiscalSubmitOutcome.ACCEPTED, externalNumber: 'EXT-BY-LOT' }
        ]
      })
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      expect((await give(lot.id)).status).toBe(OK)
      expect((await row(made.documentIds[0] as string)).externalNumber).toBe('EXT-BY-LOT')
      expect(asked.calls).toBe(1)
      expect((await row(made.documentIds[1] as string)).rejectionReason).toBe(
        FiscalRejectionReasons.BATCH_ABANDONED
      )
    })

    it('keeps a refusal the authority gave to a document as its own refusal, not as an abandoned one', async () => {
      const { made, lot } = await pendingPastWindow()
      asked.consultOne = index =>
        index === 0
          ? { state: FiscalConsultState.REJECTED, reason: '802' }
          : { state: FiscalConsultState.NOT_FOUND }
      const answer = await give(lot.id)
      expect(answer.status).toBe(OK)
      expect(await row(made.documentIds[0] as string)).toMatchObject({
        status: FiscalDocumentStatus.REJECTED,
        rejectionReason: '802'
      })
    })

    it('changes NOTHING when the authority cannot be asked about a document: 409 authority_unreachable, the lot and its documents as they were', async () => {
      const { made, lot } = await pendingPastWindow()
      asked.consultOne = () => {
        throw new Error('the authority is down')
      }
      const answer = await give(lot.id)
      expect(answer.status).toBe(409)
      expect(reasonOf(answer.body)).toBe('authority_unreachable')
      expect(await lotRow(lot.id)).toMatchObject({
        status: FiscalBatchStatus.PENDING,
        abandonedAt: null
      })
      for (const id of made.documentIds) {
        expect((await row(id)).status).toBe(FiscalDocumentStatus.QUEUED)
      }
      expect(
        alerts.filter(alert => alert.kind === FiscalContingencyAlertKind.BATCH_ABANDONED)
      ).toHaveLength(0)
    })

    it('changes NOTHING when the authority answers "I do not know" about a document (a rate limit, a page, a refused login): that is not proof it lacks it', async () => {
      const { made, lot } = await pendingPastWindow()
      // The first document is found absent, the second is "I do not know": the lot is not given up and not even the first is refused
      asked.consultOne = index =>
        index === 0
          ? { state: FiscalConsultState.NOT_FOUND }
          : { state: FiscalConsultState.UNKNOWN }
      const answer = await give(lot.id)
      expect(answer.status).toBe(409)
      expect(reasonOf(answer.body)).toBe('authority_unreachable')
      expect(await lotRow(lot.id)).toMatchObject({
        status: FiscalBatchStatus.PENDING,
        abandonedAt: null
      })
      for (const id of made.documentIds) {
        expect((await row(id)).status).toBe(FiscalDocumentStatus.QUEUED)
      }
      expect(
        alerts.filter(alert => alert.kind === FiscalContingencyAlertKind.BATCH_ABANDONED)
      ).toHaveLength(0)
    })

    it('changes NOTHING when the lot cannot be asked about by its code', async () => {
      control.eventTakenAgoMs = 80 * HOUR_MS
      const made = await reportedWith(2)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-DOWN',
          sentAt: new Date(Date.now() - 7_200_000),
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      control.consult = () => ({ state: FiscalBatchConsultState.UNAVAILABLE })
      const answer = await give(lot.id)
      expect(answer.status).toBe(409)
      expect(reasonOf(answer.body)).toBe('authority_unreachable')
      expect((await lotRow(lot.id)).status).toBe(FiscalBatchStatus.RECEIVED)
      expect((await row(made.documentIds[0] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
    })

    it('does not give up a lot that is inside its window with no fault, a finished one, one a step ran for a moment ago, or one already given up', async () => {
      const inside = await reportedWith(1)
      const [open] = await lotsOf(inside.id)
      if (open === undefined) throw new Error('no lot')
      await age(open.id)
      const early = await give(open.id)
      expect(early.status).toBe(409)
      expect(reasonOf(early.body)).toBe('batch_not_abandonable')
      // A fault that goes away by itself is not a reason before the window is over
      await owner.fiscalContingencyBatch.update({
        where: { id: open.id },
        data: { lastError: 'provider_unavailable', updatedAt: new Date(Date.now() - 3_600_000) }
      })
      expect(reasonOf((await give(open.id)).body)).toBe('batch_not_abandonable')
      // A fault that asking again does not mend is
      await owner.fiscalContingencyBatch.update({
        where: { id: open.id },
        data: {
          lastError: 'batch_send_id_already_used',
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      const fixed = await give(open.id)
      expect(fixed.status).toBe(OK)
      expect((await lotRow(open.id)).abandonReason).toBe('batch_send_id_already_used')
      // Given up twice
      expect(reasonOf((await give(open.id)).body)).toBe('batch_already_abandoned')
      // A step ran a moment ago
      const { lot } = await pendingPastWindow()
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: { updatedAt: new Date() }
      })
      expect(reasonOf((await give(lot.id)).body)).toBe('batch_step_running')
      // A finished lot
      await age(lot.id)
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-DONE',
          sentAt: new Date(Date.now() - 7_200_000)
        }
      })
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.PROCESSED,
          processedAt: new Date(),
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      expect(reasonOf((await give(lot.id)).body)).toBe('batch_processed')
    })

    it('does not give up a received lot until the hours the authority has to answer are over: it may still finish the lot', async () => {
      // The window closed 3 hours ago: the lot is still asked about for 6 more hours
      control.eventTakenAgoMs = 75 * HOUR_MS
      const made = await reportedWith(1)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-STILL',
          sentAt: new Date(Date.now() - 7_200_000),
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      const early = await give(lot.id)
      expect(early.status).toBe(409)
      expect(reasonOf(early.body)).toBe('batch_not_abandonable')
      expect(asked.calls).toBe(0)
      expect((await row(made.documentIds[0] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
    })

    it('does not refuse the documents of a lot the authority says it is still deciding, inside the hours it has to answer', async () => {
      const made = await reportedWith(1)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-DECIDING',
          sentAt: new Date(Date.now() - 7_200_000),
          lastError: 'lot_refused',
          updatedAt: new Date(Date.now() - 3_600_000)
        }
      })
      control.consult = () => ({ state: FiscalBatchConsultState.PENDING })
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      const answer = await give(lot.id)
      expect(answer.status).toBe(409)
      expect(reasonOf(answer.body)).toBe('authority_still_deciding')
      expect(asked.calls).toBe(0)
      expect((await row(made.documentIds[0] as string)).status).toBe(FiscalDocumentStatus.QUEUED)
      expect((await lotRow(lot.id)).status).toBe(FiscalBatchStatus.RECEIVED)
    })

    it('makes a document refused as abandoned again by the same road as one the authority refused for its data: the same fields, the same stable code', async () => {
      control.perBatch = 1
      const made = await reportedWith(2)
      const [first, second] = await lotsOf(made.id)
      if (first === undefined || second === undefined) throw new Error('no lots')
      // The first lot is decided by the authority: its document is refused for its data (a code of the authority)
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'CODE-DATA' }
      await batches.process(ctx.orgA.id, first.id)
      control.consult = () => ({
        state: FiscalBatchConsultState.DONE,
        verdicts: [{ index: 0, outcome: FiscalSubmitOutcome.REJECTED, reason: '802' }]
      })
      await batches.process(ctx.orgA.id, first.id)
      // The second lot is given up on a fault that asking again does not mend
      await owner.fiscalContingencyBatch.update({
        where: { id: second.id },
        data: { lastError: 'lot_refused', updatedAt: new Date(Date.now() - 3_600_000) }
      })
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      expect((await give(second.id)).status).toBe(OK)
      const [dataId, abandonedId] = made.documentIds as [string, string]
      expect((await row(dataId)).rejectionReason).toBe('802')
      expect((await row(abandonedId)).rejectionReason).toBe(FiscalRejectionReasons.BATCH_ABANDONED)
      const fields = (id: string) =>
        row(id).then(doc => ({
          status: doc.status,
          contingencyId: doc.contingencyId,
          rejectionReason: doc.rejectionReason,
          rejectedAt: doc.rejectedAt === null ? null : 'set',
          attempts: doc.attempts,
          submission: doc.submission
        }))
      const before = [await fields(dataId), await fields(abandonedId)]
      // Both were refused once: the same submission, and each keeps the generation code of its document (it is derived from the document, not
      // from the submission), so what the authority took of either is refused as already there when it is sent again
      expect(before[0]?.submission).toBe(before[1]?.submission)
      for (const id of [dataId, abandonedId]) {
        expect((await asAdminA().post(ApiRoutes.fiscal.documents.retry(id)).send({})).status).toBe(
          OK
        )
      }
      const after = [await fields(dataId), await fields(abandonedId)]
      expect(after[0]).toEqual(after[1])
      expect(after[0]).toMatchObject({
        status: FiscalDocumentStatus.QUEUED,
        contingencyId: null,
        rejectionReason: null,
        rejectedAt: null,
        attempts: 0
      })
    })

    it('leaves a lot given up as it is when a step that was in flight writes afterwards: a step guarded by the state does nothing, one that is not is refused by the database', async () => {
      const { lot } = await pendingPastWindow()
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      expect((await give(lot.id)).status).toBe(OK)
      const given = await lotRow(lot.id)
      // What a late send or a late question does: it writes only a lot that is still pending or received
      const late = await owner.fiscalContingencyBatch.updateMany({
        where: {
          id: lot.id,
          status: { in: [FiscalBatchStatus.PENDING, FiscalBatchStatus.RECEIVED] }
        },
        data: { sendAttempts: { increment: 1 }, lastError: 'late' }
      })
      expect(late.count).toBe(0)
      // What a write that forgot the state would do: the guard refuses it
      await expect(
        owner.fiscalContingencyBatch.update({ where: { id: lot.id }, data: { lastError: 'late' } })
      ).rejects.toThrow(/given up does not change/)
      await expect(
        owner.fiscalContingencyBatch.update({
          where: { id: lot.id },
          data: { status: FiscalBatchStatus.PROCESSED }
        })
      ).rejects.toThrow()
      expect(await lotRow(lot.id)).toMatchObject({
        status: FiscalBatchStatus.ABANDONED,
        lastError: given.lastError,
        sendAttempts: given.sendAttempts
      })
    })

    it('is a lot nothing asks about again: no send, no question, no job', async () => {
      const { lot } = await pendingPastWindow()
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      expect((await give(lot.id)).status).toBe(OK)
      control.send = { outcome: FiscalBatchSendOutcome.RECEIVED, batchCode: 'NEVER' }
      const before = stepJobs().length
      expect(await batches.process(ctx.orgA.id, lot.id)).toBe('nothing')
      await contingencies.askBatch(ctx.orgA.id, lot.id)
      expect(sent).toHaveLength(0)
      expect(stepJobs()).toHaveLength(before)
    })

    it('gives the accountant the report of the lot: what became of each document, with no receiver and no payload', async () => {
      const { made, lot } = await pendingPastWindow()
      asked.consultOne = () => ({ state: FiscalConsultState.NOT_FOUND })
      await give(lot.id)
      const read = await asAdminA().get(ApiRoutes.fiscal.contingency.batch(lot.id))
      expect(read.status).toBe(OK)
      const data = (
        read.body as { data: { documents: { id: string; rejectionReason: string | null }[] } }
      ).data
      expect(data.documents.map(doc => doc.id)).toEqual(made.documentIds)
      expect(data.documents.every(doc => doc.rejectionReason === 'batch_abandoned')).toBe(true)
      const text = JSON.stringify(read.body)
      for (const secret of ['receiver', 'payload', 'encrypted'])
        expect(text.toLowerCase()).not.toContain(secret)
      expect(
        (await api(app, ctx.adminB, ctx.storeB).get(ApiRoutes.fiscal.contingency.batch(lot.id)))
          .status
      ).toBe(404)
    })

    // The guards of the lot given up that two people (a double click, two tabs) or a step in flight test at the same instant. Each case holds
    // the overlap with something the case controls (a question to the authority that waits, a row held by another connection), never with a sleep.
    describe('when something else touches the lot while it is given up', () => {
      const batchAlerts = () =>
        alerts.filter(alert => alert.kind === FiscalContingencyAlertKind.BATCH_ABANDONED)

      it('does every effect once when two calls give up the same lot at the same time: one alert, one audit entry, one settlement of each document, and never a 5xx', async () => {
        const { made, lot } = await pendingPastWindow()
        // Both calls are held at the first question to the authority: it comes after the checks of the lot (so both passed them while the lot
        // was still pending) and before anything changes. The case lets them go together once both are there.
        let arrived = 0
        let release: () => void = () => undefined
        const together = new Promise<void>(resolve => {
          release = resolve
        })
        asked.byIndex = {
          before: index => {
            if (index !== 0) return Promise.resolve()
            arrived += 1
            if (arrived === 2) release()
            // A second call that never gets here fails the case at once, with the reason, and does not leave the first one hanging
            let timer: NodeJS.Timeout | undefined
            return Promise.race([
              together,
              new Promise<void>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error('the second call never reached the authority')),
                  10_000
                )
              })
            ]).finally(() => clearTimeout(timer))
          },
          answer: index =>
            index === 0 ? ACCEPTED_BY_AUTHORITY(index) : { state: FiscalConsultState.NOT_FOUND }
        }
        const answers = await Promise.all([give(lot.id), give(lot.id)])
        expect(arrived).toBe(2)
        // The one that lost is told the lot is as it asked (200) or that a step ran meanwhile (409): both are right, because giving a lot up is
        // idempotent (the second finds it given up and answers with the same report); what is never right is a failure of the server
        for (const answer of answers) expect([OK, 409]).toContain(answer.status)
        expect(answers.filter(answer => answer.status === OK).length).toBeGreaterThanOrEqual(1)
        for (const answer of answers.filter(item => item.status === 409)) {
          expect(reasonOf(answer.body)).toBe('batch_step_running')
        }
        // The lot, and each document settled once
        expect(await lotRow(lot.id)).toMatchObject({
          status: FiscalBatchStatus.ABANDONED,
          abandonReason: 'window_over'
        })
        const accepted = await row(made.documentIds[0] as string)
        expect(accepted).toMatchObject({
          status: FiscalDocumentStatus.ACCEPTED,
          externalNumber: 'HELD-0',
          claimToken: null,
          attempts: 1
        })
        expect(await row(made.documentIds[1] as string)).toMatchObject({
          status: FiscalDocumentStatus.REJECTED,
          rejectionReason: FiscalRejectionReasons.BATCH_ABANDONED,
          claimToken: null,
          submission: 2,
          attempts: 0
        })
        // Told once, and written once in the audit trail
        expect(batchAlerts()).toHaveLength(1)
        const entries = await waitForAuditEntries(owner, {
          action: AuditAction.FISCAL_BATCH_ABANDONED,
          resourceId: made.id
        })
        expect(entries).toHaveLength(1)
        // Another call afterwards finds it given up and is told so, with nothing more done
        expect(reasonOf((await give(lot.id)).body)).toBe('batch_already_abandoned')
        expect(batchAlerts()).toHaveLength(1)
      })

      it('does not close the lot while one of its documents is still held by a step that is alive: it is left as it was, with nothing refused, told or written', async () => {
        const { made, lot } = await pendingPastWindow()
        const [firstId, secondId] = made.documentIds as [string, string]
        asked.byIndex = {
          // A step of the lot claims the second document after the checks and before the lot is closed: it is in flight, with a claim whose
          // lease is not over (touched now, so it ends a whole lease from now), and the person's call must not refuse it nor close the lot over it
          before: async index => {
            if (index !== 1) return
            await owner.fiscalDocument.update({
              where: { id: secondId },
              data: {
                status: FiscalDocumentStatus.SUBMITTED,
                claimToken: 'live-step-claim',
                updatedAt: new Date()
              }
            })
          },
          answer: () => ({ state: FiscalConsultState.NOT_FOUND })
        }
        const answer = await give(lot.id)
        expect(answer.status).toBe(409)
        expect(reasonOf(answer.body)).toBe('batch_step_running')
        expect(await lotRow(lot.id)).toMatchObject({
          status: FiscalBatchStatus.PENDING,
          abandonedAt: null,
          abandonReason: null
        })
        // The document that was free to refuse is not refused either: all of it is undone together
        expect(await row(firstId)).toMatchObject({
          status: FiscalDocumentStatus.QUEUED,
          rejectionReason: null,
          submission: 1
        })
        expect(await row(secondId)).toMatchObject({
          status: FiscalDocumentStatus.SUBMITTED,
          claimToken: 'live-step-claim'
        })
        expect(batchAlerts()).toHaveLength(0)
        expect(
          await owner.auditLog.count({
            where: { action: AuditAction.FISCAL_BATCH_ABANDONED, resourceId: made.id }
          })
        ).toBe(0)
      })

      it('closes the lot over a document whose claim lease is over: the step that held it is gone, so the document is refused with the rest', async () => {
        const { made, lot } = await pendingPastWindow()
        const [firstId, secondId] = made.documentIds as [string, string]
        // A step claimed the second document and stopped before its verdict: its lease ended a minute ago
        await owner.fiscalDocument.update({
          where: { id: secondId },
          data: {
            status: FiscalDocumentStatus.SUBMITTED,
            claimToken: 'dead-step-claim',
            updatedAt: new Date(Date.now() - FiscalLimits.CLAIM_LEASE_MS - 60_000)
          }
        })
        asked.byIndex = {
          before: () => Promise.resolve(),
          answer: () => ({ state: FiscalConsultState.NOT_FOUND })
        }
        const answer = await give(lot.id)
        expect(answer.status).toBe(OK)
        expect((await lotRow(lot.id)).status).toBe(FiscalBatchStatus.ABANDONED)
        for (const id of [firstId, secondId]) {
          expect(await row(id)).toMatchObject({
            status: FiscalDocumentStatus.REJECTED,
            rejectionReason: FiscalRejectionReasons.BATCH_ABANDONED,
            claimToken: null
          })
        }
        expect(batchAlerts()).toHaveLength(1)
      })

      it('does not close a lot a step touched after it was read, even if the step left its state as it was: it is left as it was and the person is told a step ran', async () => {
        const { made, lot } = await pendingPastWindow()
        asked.byIndex = {
          // A step of the lot fails and backs off after the checks and before the lot is closed: the state of the lot does not change, its
          // `updated_at` does, and that is the only sign the call of the person has that the lot is no longer as it read it
          before: async index => {
            if (index !== 1) return
            await owner.fiscalContingencyBatch.update({
              where: { id: lot.id },
              data: { lastError: 'provider_unavailable', sendAttempts: { increment: 1 } }
            })
          },
          answer: () => ({ state: FiscalConsultState.NOT_FOUND })
        }
        const answer = await give(lot.id)
        expect(answer.status).toBe(409)
        expect(reasonOf(answer.body)).toBe('batch_step_running')
        expect(await lotRow(lot.id)).toMatchObject({
          status: FiscalBatchStatus.PENDING,
          abandonedAt: null,
          abandonReason: null,
          lastError: 'provider_unavailable'
        })
        for (const id of made.documentIds) {
          expect(await row(id)).toMatchObject({
            status: FiscalDocumentStatus.QUEUED,
            rejectionReason: null,
            submission: 1
          })
        }
        expect(batchAlerts()).toHaveLength(0)
        expect(
          await owner.auditLog.count({
            where: { action: AuditAction.FISCAL_BATCH_ABANDONED, resourceId: made.id }
          })
        ).toBe(0)
      })

      it('makes the settlement of a document wait for whoever else holds its row, and applies the verdict only afterwards, once', async () => {
        const { made, lot } = await pendingPastWindow()
        const [firstId] = made.documentIds as [string, string]
        asked.consultOne = index =>
          index === 0 ? ACCEPTED_BY_AUTHORITY(index) : { state: FiscalConsultState.NOT_FOUND }
        // Another connection holds the row of the first document in the way a write of a table that points at it does (a key share): it does
        // not stop a plain update of the row, but it does stop the lock the settlement takes to read the document before it claims it
        const holder = new pg.Client({ connectionString: connectionUrls().owner })
        const watcher = new pg.Client({ connectionString: connectionUrls().owner })
        let pending: Promise<{ status: number }> | null = null
        try {
          await holder.connect()
          await watcher.connect()
          const holderPid = (
            (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }
          ).pid
          await holder.query('BEGIN')
          await holder.query('SELECT id FROM fiscal_documents WHERE id = $1 FOR KEY SHARE', [
            firstId
          ])
          let finished = false
          const call = give(lot.id).then(answer => {
            finished = true
            return answer
          })
          pending = call
          // The call reaches the settlement and WAITS on the row: seen in the database (a session blocked by the holder), never assumed from
          // the time it takes
          const waiting = async (): Promise<boolean> => {
            const seen = await watcher.query(
              'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
              [holderPid]
            )
            return (seen.rowCount ?? 0) > 0
          }
          let blocked = false
          for (let tries = 0; tries < 200 && !finished && !blocked; tries += 1) {
            blocked = await waiting()
            if (!blocked) await new Promise(resolve => setTimeout(resolve, 50))
          }
          expect(blocked).toBe(true)
          // While it waits nothing was decided
          expect(finished).toBe(false)
          expect((await row(firstId)).status).toBe(FiscalDocumentStatus.QUEUED)
          await holder.query('ROLLBACK')
          const answer = await call
          expect(answer.status).toBe(OK)
          expect(await row(firstId)).toMatchObject({
            status: FiscalDocumentStatus.ACCEPTED,
            externalNumber: 'HELD-0',
            attempts: 1
          })
          expect(batchAlerts()).toHaveLength(1)
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined)
          // The call that was waiting ends before the next case starts, whatever happened above
          if (pending !== null) await pending.catch(() => undefined)
          await holder.end().catch(() => undefined)
          await watcher.end().catch(() => undefined)
        }
      })
    })
  })

  describe('the questions about the lots are spaced for the whole contingency', () => {
    it('waits a minute for a few lots and longer as lots ask at once, so the authority gets at most one question for each spacing', async () => {
      const made = await reportedWith(1)
      const [first] = await lotsOf(made.id)
      if (first === undefined) throw new Error('no lot')
      expect(await contingencies.consultDelayMs(ctx.orgA.id, made.id)).toBe(
        FiscalBatchLimits.CONSULT_DELAY_MS
      )
      const lots = 20
      for (let sequence = 2; sequence <= lots; sequence += 1) {
        await owner.fiscalContingencyBatch.create({
          data: {
            organizationId: ctx.orgA.id,
            contingencyId: made.id,
            sequence: sequence + 1000,
            sendId: `${prefix}-spacing-${sequence}`,
            documentCount: 1,
            status: FiscalBatchStatus.RECEIVED,
            batchCode: `SPACING-${sequence}`,
            sentAt: new Date()
          }
        })
      }
      // 19 lots asking: 19 x spacing is more than a minute
      expect(await contingencies.consultDelayMs(ctx.orgA.id, made.id)).toBe(
        (lots - 1) * FiscalBatchLimits.CONSULT_SPACING_MS
      )
    })

    it('stops asking a lot after the window plus the hours the authority has to answer, whatever the questions spent', async () => {
      // The window closed more than the time the authority has to answer ago
      control.eventTakenAgoMs =
        72 * HOUR_MS + FiscalBatchLimits.CONSULT_AFTER_WINDOW_MS + 2 * HOUR_MS
      const made = await reportedWith(1)
      const [lot] = await lotsOf(made.id)
      if (lot === undefined) throw new Error('no lot')
      await owner.fiscalContingencyBatch.update({
        where: { id: lot.id },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: 'CODE-OLD',
          sentAt: new Date(Date.now() - 7_200_000)
        }
      })
      let asks = 0
      control.consult = () => {
        asks += 1
        return { state: FiscalBatchConsultState.PENDING }
      }
      expect(await batches.process(ctx.orgA.id, lot.id)).toBe('nothing')
      expect(asks).toBe(0)
      expect((await lotRow(lot.id)).lastError).toBe('no_verdict')
    })
  })
})
