import { randomUUID } from 'node:crypto'

import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  CredentialCipher,
  fiscalDocumentPayloadAad,
  fiscalIssuerCredentialsAad
} from '@platform/core/crypto'
import { JobContext, PrismaService, type PrismaTransaction } from '@platform/core/database'
import {
  FiscalBatchAbandonReasons,
  FiscalBatchConflictReasons,
  FiscalBatchConsultState,
  FiscalBatchFailures,
  FiscalBatchLimits,
  FiscalBatchSendOutcome,
  FiscalBatchSettledStatuses,
  FiscalBatchStatus,
  FiscalBatchNoGroundsErrors,
  FiscalConsultState,
  FiscalContingencyAlertKind,
  FiscalContingencyCodePattern,
  FiscalContingencyLimits,
  FiscalContingencyStatus,
  type FiscalEnvironment,
  FiscalDocumentStatus,
  FiscalLimits,
  FiscalRejectionReasons,
  FiscalResourceTypes,
  FiscalSubmitOutcome,
  SealedValueKind
} from '@platform/core/domain'
import {
  ErrorCodes,
  errorName,
  HttpStatusCodes,
  PlatformException,
  resourceNotFound
} from '@platform/core/errors'
import { DomainEvents } from '@platform/core/event-bus'
import { Events } from '@platform/core/events'
import type {
  BuiltDocument,
  FiscalBatchRequest,
  FiscalBatchVerdict,
  SubmitResult,
  FiscalDocumentProvider,
  ProviderContext,
  StoredFiscalDocument
} from '@platform/fiscal/sdk'

import { FiscalContingencyService } from './fiscal-contingency.service'
import { FiscalDocumentsService } from './fiscal-documents.service'
import type { FiscalActor } from './fiscal-issuer.service'
import { FiscalProviderRegistry } from './fiscal-provider.registry'
import { cappedResponse, record } from './json'
import { openSealed, rethrowUnlessUnreadable } from './sealed-open'
import { withTimeout } from './with-timeout'

type SubmitBatch = NonNullable<FiscalDocumentProvider['submitBatch']>
type ConsultBatch = NonNullable<FiscalDocumentProvider['consultBatch']>

// What a person is told about a lot (D16-B): its state, what became of each document, and the documents that still owe their transmission, for
// the accountant. Never the receiver, the payload or an answer of the authority.
export interface FiscalBatchReportDocument {
  id: string
  documentType: string
  sequenceNumber: number
  correlative: number | null
  externalNumber: string | null
  totalCents: number
  currency: string
  status: string
  rejectionReason: string | null
  rejectedAt: string | null
}

export interface FiscalBatchReport {
  id: string
  contingencyId: string
  sequence: number
  status: string
  documentCount: number
  lastError: string | null
  abandonedAt: string | null
  abandonReason: string | null
  // What became of the documents of the lot: kept by the authority (accepted), refused by it with its own verdict, refused because the lot was
  // given up (they still owe their transmission), and still held
  counts: { accepted: number; refusedByAuthority: number; abandoned: number; held: number }
  documents: FiscalBatchReportDocument[]
}

// What one step of a lot did, for the job that ran it: nothing left to do, or the lot asks again (the job that ran it has queued the next step)
export enum FiscalBatchStepResult {
  NOTHING = 'nothing',
  SENT = 'sent',
  WAITING = 'waiting',
  PROCESSED = 'processed'
}

// The lots of the documents of a reported contingency (D16): sends each one, asks the authority how it went and gives every document its
// verdict the way a document sent alone is decided. One step for each job: the send, then a question every so often until every document has
// its verdict. The authority is reached between two units of work, never inside one. Throws when the authority did not answer or refused
// the lot, so the queue asks again with its backoff (the whole window of the lot); a lot that cannot go forward is told by `last_error`.
@Injectable()
export class FiscalBatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly cipher: CredentialCipher,
    private readonly providers: FiscalProviderRegistry,
    private readonly logger: PinoLogger,
    private readonly jobContext: JobContext,
    private readonly contingencies: FiscalContingencyService,
    private readonly documents: FiscalDocumentsService,
    private readonly events: DomainEvents
  ) {
    this.logger.setContext(FiscalBatchService.name)
  }

  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganizationOrRequest(organizationId, work, {
      maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
      timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
    })
  }

  async process(organizationId: string, batchId: string): Promise<FiscalBatchStepResult> {
    const lot = await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.findFirst({
        where: { id: batchId, organizationId },
        include: { contingency: true }
      })
    )
    if (lot === null || FiscalBatchSettledStatuses.includes(lot.status as FiscalBatchStatus)) {
      return FiscalBatchStepResult.NOTHING
    }
    const contingency = lot.contingency
    // Only a reported contingency has lots; one that is not (rolled back, never reported) has nothing to send
    if ((contingency.status as FiscalContingencyStatus) !== FiscalContingencyStatus.REPORTED) {
      return FiscalBatchStepResult.NOTHING
    }
    const ready = await this.prepare(organizationId, lot, contingency)
    if (!ready.ok) {
      await this.fail(organizationId, batchId, ready.failure)
      throw new Error(ready.message)
    }
    const { submitBatch, consultBatch, issuer, credentials, held, built, request } = ready
    const issuerInput = this.contingencies.issuerInput(issuer)
    if ((lot.status as FiscalBatchStatus) === FiscalBatchStatus.PENDING) {
      return this.send(
        organizationId,
        lot,
        contingency.windowEndsAt,
        submitBatch,
        request,
        { issuer: issuerInput, credentials },
        held.length
      )
    }
    if (lot.batchCode === null) {
      await this.fail(organizationId, batchId, FiscalBatchFailures.PROVIDER_ANSWER_INVALID)
      throw new Error('a received lot has no code')
    }
    return this.consult(
      organizationId,
      lot,
      contingency.windowEndsAt,
      consultBatch,
      lot.batchCode,
      request,
      { issuer: issuerInput, credentials },
      held,
      built
    )
  }

  // What a step needs to talk to the authority about a lot: its provider, the issuer and the credentials it was made with, and the documents of
  // the lot as they were sent. Never throws: what stops it is a code (kept on the lot by the step that runs it, or told to the person who asks).
  private async prepare(
    organizationId: string,
    lot: { id: string; sendId: string; documentCount: number },
    contingency: { providerId: string; environment: string }
  ): Promise<
    | {
        ok: true
        provider: FiscalDocumentProvider
        submitBatch: SubmitBatch
        consultBatch: ConsultBatch
        issuer: NonNullable<Awaited<ReturnType<FiscalBatchService['loadIssuer']>>>
        credentials: Record<string, unknown>
        held: readonly { id: string; status: string }[]
        built: readonly BuiltDocument[]
        request: FiscalBatchRequest
      }
    | { ok: false; failure: string; message: string }
  > {
    const batchId = lot.id
    const provider = this.providers.find(contingency.providerId)
    const submitBatch = provider?.submitBatch?.bind(provider)
    const consultBatch = provider?.consultBatch?.bind(provider)
    if (provider === undefined || submitBatch === undefined || consultBatch === undefined) {
      return {
        ok: false,
        failure: FiscalBatchFailures.PROVIDER_UNAVAILABLE,
        message: 'the fiscal provider of the lot cannot send lots'
      }
    }
    const issuer = await this.loadIssuer(organizationId)
    // The lot was made for a provider and an environment: an issuer that changed since is not the one its credentials belong to
    if (
      issuer === null ||
      issuer.providerId !== contingency.providerId ||
      (issuer.environment as FiscalEnvironment) !== (contingency.environment as FiscalEnvironment)
    ) {
      return {
        ok: false,
        failure: FiscalBatchFailures.ISSUER_CHANGED,
        message: 'the issuer changed since the lot was made'
      }
    }
    let credentials: Record<string, unknown> = {}
    if (issuer.credentialsEncrypted !== null) {
      try {
        credentials = openSealed(
          this.cipher,
          this.logger,
          issuer.credentialsEncrypted,
          SealedValueKind.ISSUER_CREDENTIALS,
          { organizationId, batchId },
          false,
          fiscalIssuerCredentialsAad(organizationId)
        )
      } catch (error) {
        rethrowUnlessUnreadable(error)
        return {
          ok: false,
          failure: FiscalBatchFailures.CREDENTIALS_UNREADABLE,
          message: 'the credentials of the issuer cannot be read'
        }
      }
    }
    const held = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findMany({
        where: { organizationId, batchId },
        orderBy: { sequenceNumber: 'asc' },
        select: {
          id: true,
          status: true,
          documentType: true,
          builtPayloadEncrypted: true,
          providerData: true
        }
      })
    )
    const stored: StoredFiscalDocument[] = []
    const built: BuiltDocument[] = []
    for (const doc of held) {
      const unreadable = {
        ok: false,
        failure: FiscalBatchFailures.DOCUMENT_UNREADABLE,
        message: 'a document of the lot cannot be read'
      } as const
      if (doc.builtPayloadEncrypted === null) return unreadable
      let payload: Record<string, unknown>
      try {
        payload = openSealed(
          this.cipher,
          this.logger,
          doc.builtPayloadEncrypted,
          SealedValueKind.BUILT_PAYLOAD,
          { organizationId, batchId, documentId: doc.id },
          false,
          fiscalDocumentPayloadAad(organizationId, doc.id)
        )
      } catch (error) {
        rethrowUnlessUnreadable(error)
        return unreadable
      }
      stored.push({
        documentType: doc.documentType,
        externalNumber: null,
        providerData: doc.providerData === null ? null : record(doc.providerData),
        payload
      })
      built.push({ documentType: doc.documentType, payload, missingReceiverFields: [] })
    }
    if (stored.length !== lot.documentCount) {
      // Never sent short: a lot that lost a document is not the lot the authority was told of
      return {
        ok: false,
        failure: FiscalBatchFailures.DOCUMENT_UNREADABLE,
        message: 'the lot does not hold the documents it was made with'
      }
    }
    return {
      ok: true,
      provider,
      submitBatch,
      consultBatch,
      issuer,
      credentials,
      held: held.map(doc => ({ id: doc.id, status: doc.status })),
      built,
      request: { sendId: lot.sendId, documents: stored }
    }
  }

  private loadIssuer(organizationId: string) {
    return this.unit(organizationId, () =>
      this.prisma.client.fiscalIssuer.findUnique({ where: { organizationId } })
    )
  }

  // The send of a lot. Only inside the window the authority gives to send the documents of a reported contingency, counted from the instant it
  // took the event (the seal of the event, not the release of the documents): after it nothing is sent and the lot stays as it is for a person.
  private async send(
    organizationId: string,
    lot: {
      id: string
      contingencyId: string
      sendId: string
      sendAttempts: number
      consultAttempts: number
    },
    windowEndsAt: Date | null,
    submitBatch: SubmitBatch,
    request: FiscalBatchRequest,
    parts: { issuer: ProviderContext['issuer']; credentials: ProviderContext['credentials'] },
    documents: number
  ): Promise<FiscalBatchStepResult> {
    if (windowEndsAt === null || Date.now() > windowEndsAt.getTime()) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.WINDOW_CLOSED)
      return FiscalBatchStepResult.NOTHING
    }
    const context: ProviderContext = {
      ...parts,
      idempotencyKey: `${organizationId}:batch:${lot.sendId}`,
      attempt: lot.sendAttempts + 1
    }
    await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.updateMany({
        where: { id: lot.id, organizationId, status: FiscalBatchStatus.PENDING },
        data: { sendAttempts: { increment: 1 } }
      })
    )
    let result
    try {
      result = await withTimeout(
        () => submitBatch(request, context),
        FiscalLimits.PROVIDER_CALL_TIMEOUT_MS * Math.max(1, Math.ceil(documents / 10))
      )
    } catch (error) {
      // What a provider throws may carry data of a document: only the name of the error is kept
      this.logger.warn(
        { batchId: lot.id, err: errorName(error) },
        'a fiscal provider failed while sending a lot'
      )
      result = null
    }
    if (result === null || result.outcome === FiscalBatchSendOutcome.UNAVAILABLE) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.PROVIDER_UNAVAILABLE)
      throw new Error('the fiscal provider did not answer the send of a lot')
    }
    if (result.outcome === FiscalBatchSendOutcome.REJECTED) {
      // A code of the shape of a code; free text (it may carry data of a document) is not kept. The lot stays pending and is sent again with the
      // same send id by the next attempt of the queue: a fault of the moment goes away, a refusal for good is told by its code to whoever reads it.
      await this.fail(
        organizationId,
        lot.id,
        typeof result.reason === 'string' && FiscalContingencyCodePattern.test(result.reason)
          ? result.reason
          : FiscalBatchFailures.LOT_REFUSED,
        result.response
      )
      throw new Error('the fiscal provider refused the lot')
    }
    const code = result.batchCode.trim()
    if (code === '' || code.length > 100) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.PROVIDER_ANSWER_INVALID)
      throw new Error('the fiscal provider gave a lot a code that cannot be kept')
    }
    const response =
      result.response === undefined
        ? undefined
        : cappedResponse(result.response, FiscalLimits.RESPONSE_MAX_CHARS)
    const taken = await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.updateMany({
        where: { id: lot.id, organizationId, status: FiscalBatchStatus.PENDING },
        data: {
          status: FiscalBatchStatus.RECEIVED,
          batchCode: code,
          sentAt: new Date(),
          lastError: null,
          ...(response === undefined ? {} : { response })
        }
      })
    )
    if (taken.count === 0) return FiscalBatchStepResult.NOTHING
    this.audit.log({
      action: AuditAction.FISCAL_BATCH_SENT,
      actor: { system: true },
      organizationId,
      resourceType: FiscalResourceTypes.CONTINGENCY,
      resourceId: lot.contingencyId,
      metadata: { batchId: lot.id, documents }
    })
    // The authority answers a lot some minutes after it took it: asked soon, and again until every document has its verdict
    await this.contingencies.enqueueBatchStep(
      organizationId,
      lot.id,
      lot.sendAttempts + lot.consultAttempts + 1,
      FiscalBatchLimits.CONSULT_DELAY_MS
    )
    return FiscalBatchStepResult.SENT
  }

  private async consult(
    organizationId: string,
    lot: { id: string; contingencyId: string; sendAttempts: number; consultAttempts: number },
    windowEndsAt: Date | null,
    consultBatch: ConsultBatch,
    batchCode: string,
    request: FiscalBatchRequest,
    parts: { issuer: ProviderContext['issuer']; credentials: ProviderContext['credentials'] },
    held: readonly { id: string; status: string }[],
    built: readonly BuiltDocument[]
  ): Promise<FiscalBatchStepResult> {
    // The consultations of a lot that never ends are bounded by the questions it spent and by the time: after the last one the lot says so and
    // stops asking by itself (the nightly check starts the count again only for a lot still inside the time); what is left is for a person to
    // give up
    // The questions are spaced by the lots that are asking (a contingency of 400 lots would spend 4,500 questions in more than the 72 hours), so
    // the bound is the time: the window plus the hours the authority has to answer; a lot with no verdict by then is an incident a person gives up
    if (
      lot.consultAttempts >= FiscalBatchLimits.CONSULT_MAX_ATTEMPTS ||
      (windowEndsAt !== null &&
        Date.now() > windowEndsAt.getTime() + FiscalBatchLimits.CONSULT_AFTER_WINDOW_MS)
    ) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.NO_VERDICT)
      return FiscalBatchStepResult.NOTHING
    }
    const context: ProviderContext = {
      ...parts,
      // One key for each question: a provider that answers a repeated key with the first answer would never see the lot finish
      idempotencyKey: `${organizationId}:batch:${lot.id}:consult:${lot.consultAttempts + 1}`,
      attempt: lot.consultAttempts + 1
    }
    let result
    try {
      result = await withTimeout(
        () => consultBatch(batchCode, request, context),
        FiscalLimits.PROVIDER_CALL_TIMEOUT_MS
      )
    } catch (error) {
      this.logger.warn(
        { batchId: lot.id, err: errorName(error) },
        'a fiscal provider failed while asking about a lot'
      )
      result = null
    }
    if (result === null || result.state === FiscalBatchConsultState.UNAVAILABLE) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.PROVIDER_UNAVAILABLE)
      throw new Error('the fiscal provider did not answer about a lot')
    }
    // Only an answer counts as a question asked (an authority that does not answer is retried by the queue and spends no question), and it
    // clears the error of an earlier attempt: the lot is healthy now
    await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.updateMany({
        where: { id: lot.id, organizationId, status: FiscalBatchStatus.RECEIVED },
        data: { consultAttempts: { increment: 1 }, consultedAt: new Date(), lastError: null }
      })
    )
    const next = lot.sendAttempts + lot.consultAttempts + 1
    const delay = await this.contingencies.consultDelayMs(organizationId, lot.contingencyId)
    if (result.state === FiscalBatchConsultState.PENDING) {
      await this.contingencies.enqueueBatchStep(organizationId, lot.id, next, delay)
      return FiscalBatchStepResult.WAITING
    }
    const verdicts = this.checkedVerdicts(result.verdicts, request.documents.length)
    if (verdicts === null) {
      await this.fail(organizationId, lot.id, FiscalBatchFailures.PROVIDER_ANSWER_INVALID)
      throw new Error('the fiscal provider gave verdicts that are not the lot')
    }
    for (const verdict of verdicts) {
      const doc = held[verdict.index]
      const document = built[verdict.index]
      if (doc === undefined || document === undefined) continue
      // A document that is decided already (by an earlier step that did not finish) is skipped; one held, or in flight with a lease that is
      // over, takes its verdict (the claim is compared when it is applied)
      if (
        (doc.status as FiscalDocumentStatus) !== FiscalDocumentStatus.QUEUED &&
        (doc.status as FiscalDocumentStatus) !== FiscalDocumentStatus.SUBMITTED
      ) {
        continue
      }
      await this.documents.settleBatchDocument(organizationId, doc.id, lot.id, document, verdict)
    }
    const left = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.count({
        where: {
          organizationId,
          batchId: lot.id,
          status: { in: [FiscalDocumentStatus.QUEUED, FiscalDocumentStatus.SUBMITTED] }
        }
      })
    )
    if (left > 0) {
      // The authority finished and did not give every document a verdict: the lot is asked about again, and says what is wrong
      await this.fail(organizationId, lot.id, FiscalBatchFailures.NO_VERDICT)
      await this.contingencies.enqueueBatchStep(organizationId, lot.id, next, delay)
      return FiscalBatchStepResult.WAITING
    }
    const done = await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.updateMany({
        where: { id: lot.id, organizationId, status: FiscalBatchStatus.RECEIVED },
        data: { status: FiscalBatchStatus.PROCESSED, processedAt: new Date(), lastError: null }
      })
    )
    if (done.count === 1) {
      this.audit.log({
        action: AuditAction.FISCAL_BATCH_PROCESSED,
        actor: { system: true },
        organizationId,
        resourceType: FiscalResourceTypes.CONTINGENCY,
        resourceId: lot.contingencyId,
        metadata: { batchId: lot.id, documents: held.length, verdicts: verdicts.length }
      })
    }
    return FiscalBatchStepResult.PROCESSED
  }

  // The verdicts as the lot can use them: each one for a document of the lot, none twice. A provider that breaks it is not believed
  // for any document (a verdict for the wrong one would decide a document the authority never answered for).
  private checkedVerdicts(
    verdicts: readonly FiscalBatchVerdict[],
    documents: number
  ): readonly FiscalBatchVerdict[] | null {
    const seen = new Set<number>()
    for (const verdict of verdicts) {
      if (
        !Number.isInteger(verdict.index) ||
        verdict.index < 0 ||
        verdict.index >= documents ||
        seen.has(verdict.index)
      ) {
        return null
      }
      seen.add(verdict.index)
    }
    return verdicts
  }

  // ---------------------------------------------------------------- a person acts (D16-B)

  // The lot with what became of each of its documents, for the person and their accountant
  async report(organizationId: string, batchId: string): Promise<FiscalBatchReport> {
    const lot = await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.findFirst({
        where: { id: batchId, organizationId }
      })
    )
    if (lot === null) throw resourceNotFound(FiscalResourceTypes.BATCH)
    const documents = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findMany({
        where: { organizationId, batchId },
        orderBy: { sequenceNumber: 'asc' },
        select: {
          id: true,
          documentType: true,
          sequenceNumber: true,
          correlative: true,
          externalNumber: true,
          totalCents: true,
          currency: true,
          status: true,
          rejectionReason: true,
          rejectedAt: true
        }
      })
    )
    const counts = { accepted: 0, refusedByAuthority: 0, abandoned: 0, held: 0 }
    for (const doc of documents) {
      const status = doc.status as FiscalDocumentStatus
      if (status === FiscalDocumentStatus.QUEUED || status === FiscalDocumentStatus.SUBMITTED) {
        counts.held += 1
      } else if (status === FiscalDocumentStatus.REJECTED) {
        if (doc.rejectionReason === (FiscalRejectionReasons.BATCH_ABANDONED as string)) {
          counts.abandoned += 1
        } else counts.refusedByAuthority += 1
      } else counts.accepted += 1
    }
    return {
      id: lot.id,
      contingencyId: lot.contingencyId,
      sequence: lot.sequence,
      status: lot.status,
      documentCount: lot.documentCount,
      lastError: lot.lastError,
      abandonedAt: lot.abandonedAt?.toISOString() ?? null,
      abandonReason: lot.abandonReason,
      counts,
      documents: documents.map(doc => ({
        id: doc.id,
        documentType: doc.documentType,
        sequenceNumber: doc.sequenceNumber,
        correlative: doc.correlative,
        externalNumber: doc.externalNumber,
        totalCents: doc.totalCents,
        currency: doc.currency,
        status: doc.status,
        rejectionReason: doc.rejectionReason,
        rejectedAt: doc.rejectedAt?.toISOString() ?? null
      }))
    }
  }

  // A person gives a lot up as an incident: the lot was sent and has no verdict after the window to send it, or it kept an error that asking again
  // does not mend. Before anything is refused the authority is asked a LAST time what it holds (the lot by its code, and each document it did not
  // answer for by its generation code): a document the authority took (the send arrived and its answer was lost) is accepted with its seal, never
  // refused, because a document refused and made again under another code would be declared twice if the authority took it and the answer
  // was lost. If the authority cannot be asked, nothing
  // changes (409 `authority_unreachable`). Only what the authority does not hold is refused with `batch_abandoned`, with the way out of the
  // retry (the document made again) and the report for the accountant.
  async abandon(
    organizationId: string,
    batchId: string,
    actor: FiscalActor
  ): Promise<FiscalBatchReport> {
    const lot = await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.findFirst({
        where: { id: batchId, organizationId },
        include: { contingency: true }
      })
    )
    if (lot === null) throw resourceNotFound(FiscalResourceTypes.BATCH)
    const status = lot.status as FiscalBatchStatus
    if (status === FiscalBatchStatus.PROCESSED) {
      throw this.conflict('the lot is finished', FiscalBatchConflictReasons.PROCESSED)
    }
    if (status === FiscalBatchStatus.ABANDONED) {
      throw this.conflict('the lot was given up', FiscalBatchConflictReasons.ALREADY_ABANDONED)
    }
    // A lot the authority took is asked about until the hours it has to answer after the window; one still undecided before then may be
    // finished by the authority (and its documents accepted) after they were refused and made again. A lot never sent has only the window.
    const windowEnd = lot.contingency.windowEndsAt?.getTime() ?? null
    const windowOver =
      windowEnd !== null &&
      Date.now() >
        windowEnd +
          (status === FiscalBatchStatus.RECEIVED ? FiscalBatchLimits.CONSULT_AFTER_WINDOW_MS : 0)
    const keptError =
      lot.lastError !== null && !FiscalBatchNoGroundsErrors.includes(lot.lastError)
        ? lot.lastError
        : null
    const reason = keptError ?? (windowOver ? FiscalBatchAbandonReasons.WINDOW_OVER : null)
    if (reason === null) {
      throw this.conflict(
        'the lot is still inside its window and has no fault that asking again does not mend',
        FiscalBatchConflictReasons.NOT_ABANDONABLE
      )
    }
    // A step of the lot that ran a moment ago may be in the middle of a call to the authority: its answer would reach a lot already given up
    // (the longest a send waits for the provider is the call timeout for each ten documents, and its lot is touched when the call starts)
    // A step is quiet for at least what a send may wait for the provider (the call timeout for each ten documents), and for the backoff of the
    // queue between two attempts of a step that failed (a refusal that is a fault of the moment is sent again by it)
    const quiet =
      FiscalLimits.PROVIDER_CALL_TIMEOUT_MS * Math.max(1, Math.ceil(lot.documentCount / 10)) +
      FiscalContingencyLimits.REPORT_RETRY_DELAY_MS
    if (Date.now() - lot.updatedAt.getTime() < quiet) {
      throw this.conflict(
        'a step of the lot ran a moment ago',
        FiscalBatchConflictReasons.STEP_RUNNING
      )
    }
    const ready = await this.prepare(organizationId, lot, lot.contingency)
    if (!ready.ok) {
      this.logger.warn(
        { batchId, failure: ready.failure },
        'a lot cannot be given up: the authority cannot be asked'
      )
      throw this.unreachable()
    }
    const parts = {
      issuer: this.contingencies.issuerInput(ready.issuer),
      credentials: ready.credentials
    }
    // What the authority holds, asked BEFORE anything changes: by the lot when it has a code, then by document for the ones it gave no verdict
    // One key for each time a person asks: a provider that answers a repeated key with its first answer would give a later try a stale one
    const nonce = randomUUID()
    const verdicts = new Map<number, SubmitResult>()
    const heldIndexes = ready.held
      .map((doc, index) => ({ doc, index }))
      .filter(
        ({ doc }) =>
          doc.status === (FiscalDocumentStatus.QUEUED as string) ||
          doc.status === (FiscalDocumentStatus.SUBMITTED as string)
      )
      .map(({ index }) => index)
    if (heldIndexes.length > 0 && status === FiscalBatchStatus.RECEIVED && lot.batchCode !== null) {
      let answer
      try {
        answer = await withTimeout(
          () =>
            ready.consultBatch(lot.batchCode as string, ready.request, {
              ...parts,
              idempotencyKey: `${organizationId}:batch:${lot.id}:abandon:${nonce}`,
              attempt: lot.consultAttempts + 1
            }),
          FiscalLimits.PROVIDER_CALL_TIMEOUT_MS
        )
      } catch (error) {
        this.logger.warn({ batchId, err: errorName(error) }, 'the last question about a lot failed')
        answer = null
      }
      if (answer === null || answer.state === FiscalBatchConsultState.UNAVAILABLE) {
        throw this.unreachable()
      }
      if (
        answer.state === FiscalBatchConsultState.PENDING &&
        !(
          lot.contingency.windowEndsAt !== null &&
          Date.now() >
            lot.contingency.windowEndsAt.getTime() + FiscalBatchLimits.CONSULT_AFTER_WINDOW_MS
        )
      ) {
        // The authority is still deciding the lot and has hours left to answer: it may still take the documents
        throw this.conflict(
          'the authority is still deciding the lot',
          FiscalBatchConflictReasons.AUTHORITY_DECIDING
        )
      }
      if (answer.state === FiscalBatchConsultState.DONE) {
        const checked = this.checkedVerdicts(answer.verdicts, ready.request.documents.length)
        if (checked === null) throw this.unreachable()
        for (const verdict of checked) {
          if (heldIndexes.includes(verdict.index)) verdicts.set(verdict.index, verdict)
        }
      }
    }
    let asking = 0
    for (const index of heldIndexes) {
      if (verdicts.has(index)) continue
      // One after the other, with a wait between: a rate limit of the authority answers a question that comes too soon with something that is
      // not an answer, and that is never read as the document being absent
      if (asking > 0) {
        await new Promise(resolve => setTimeout(resolve, FiscalBatchLimits.ABANDON_ASK_SPACING_MS))
      }
      asking += 1
      const document = ready.built[index]
      if (document === undefined) throw this.unreachable()
      let consulted
      try {
        consulted = await withTimeout(
          () =>
            ready.provider.consult(document, {
              ...parts,
              idempotencyKey: `${organizationId}:batch:${lot.id}:abandon:${nonce}:${index}`,
              attempt: 1
            }),
          FiscalLimits.PROVIDER_CALL_TIMEOUT_MS
        )
      } catch (error) {
        this.logger.warn(
          { batchId, err: errorName(error) },
          'the last question about a document failed'
        )
        consulted = null
      }
      if (consulted === null) throw this.unreachable()
      if (consulted.state === FiscalConsultState.ACCEPTED) {
        verdicts.set(index, {
          outcome: FiscalSubmitOutcome.ACCEPTED,
          externalNumber: consulted.externalNumber,
          ...(consulted.providerData === undefined ? {} : { providerData: consulted.providerData }),
          ...(consulted.response === undefined ? {} : { response: consulted.response })
        })
      } else if (consulted.state === FiscalConsultState.REJECTED) {
        verdicts.set(index, {
          outcome: FiscalSubmitOutcome.REJECTED,
          reason: consulted.reason,
          ...(consulted.response === undefined ? {} : { response: consulted.response })
        })
      } else if (consulted.state !== FiscalConsultState.NOT_FOUND) {
        // "I do not know" (a rate limit, a page, a refused login, an answer nobody knows) is NOT proof that the authority lacks the document:
        // only the authority saying it does not hold it lets the document be refused. Nothing has changed yet, so nothing is left half done.
        throw this.unreachable()
      }
    }
    // What the authority said is applied as it said it; what it does not hold is refused with the way out
    let kept = 0
    for (const [index, verdict] of [...verdicts.entries()].sort((a, b) => a[0] - b[0])) {
      const doc = ready.held[index]
      const document = ready.built[index]
      if (doc === undefined || document === undefined) continue
      if (
        await this.documents.settleBatchDocument(organizationId, doc.id, lot.id, document, verdict)
      ) {
        kept += 1
      }
    }
    // ONE unit decides it: the lot is claimed by comparing what it was when it was read (a step that touched it since moved `updated_at`, and the
    // lot is then left as it is), the documents the authority does not hold are refused in the same unit, and a document that is still held
    // (a claim of a step that is alive, or one the authority holds that could not be applied now) undoes all of it: a lot is never closed with
    // part of its documents refused, nor with one the authority may hold left to go alone
    const outcome = await this.inTx(organizationId, async tx => {
      const moved = await tx.fiscalContingencyBatch.updateMany({
        where: {
          id: lot.id,
          organizationId,
          status: { in: [FiscalBatchStatus.PENDING, FiscalBatchStatus.RECEIVED] },
          updatedAt: lot.updatedAt
        },
        data: {
          status: FiscalBatchStatus.ABANDONED,
          abandonedAt: new Date(),
          abandonReason: reason.slice(0, 100)
        }
      })
      if (moved.count === 0) return null
      const refusedIds = await this.documents.refuseAbandonedBatchDocuments(
        tx,
        organizationId,
        lot.id
      )
      const stillHeld = await tx.fiscalDocument.count({
        where: {
          organizationId,
          batchId: lot.id,
          status: { in: [FiscalDocumentStatus.QUEUED, FiscalDocumentStatus.SUBMITTED] }
        }
      })
      if (stillHeld > 0) {
        throw this.conflict(
          'a document of the lot is being decided',
          FiscalBatchConflictReasons.STEP_RUNNING
        )
      }
      this.events.publish(tx, Events.FISCAL_CONTINGENCY_ALERT, {
        organizationId,
        contingencyId: lot.contingencyId,
        kind: FiscalContingencyAlertKind.BATCH_ABANDONED
      })
      return refusedIds
    })
    const closed = outcome !== null
    const refused = outcome ?? []
    if (!closed) {
      // Given up by another call a moment ago (a double click): the lot is as the person asked
      const now = await this.unit(organizationId, () =>
        this.prisma.client.fiscalContingencyBatch.findFirst({
          where: { id: lot.id, organizationId },
          select: { status: true }
        })
      )
      if ((now?.status as FiscalBatchStatus | undefined) === FiscalBatchStatus.ABANDONED) {
        return this.report(organizationId, lot.id)
      }
      throw this.conflict(
        'a step of the lot ran while it was given up',
        FiscalBatchConflictReasons.STEP_RUNNING
      )
    }
    this.audit.log({
      action: AuditAction.FISCAL_BATCH_ABANDONED,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: FiscalResourceTypes.CONTINGENCY,
      resourceId: lot.contingencyId,
      metadata: {
        batchId: lot.id,
        reason,
        documents: ready.held.length,
        decidedByAuthority: kept,
        refused: refused.length
      },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
    return this.report(organizationId, lot.id)
  }

  private inTx<T>(organizationId: string, work: (tx: PrismaTransaction) => Promise<T>): Promise<T> {
    return this.jobContext.inOrganizationOrRequest(
      organizationId,
      () => this.prisma.transaction(work),
      { maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS, timeout: FiscalLimits.CONTEXT_TIMEOUT_MS }
    )
  }

  private conflict(message: string, reason: string): PlatformException {
    return new PlatformException(
      ErrorCodes.FISCAL_CONTINGENCY_INVALID,
      message,
      HttpStatusCodes.CONFLICT,
      { reason }
    )
  }

  // Closed on failure: a lot is never given up while the authority may hold a document of it that was not asked about
  private unreachable(): PlatformException {
    return this.conflict(
      'the authority could not be asked what it holds of the lot',
      FiscalBatchConflictReasons.AUTHORITY_UNREACHABLE
    )
  }

  // What stopped the lot on this attempt: a code, never data; kept for whoever reads the lot
  private async fail(
    organizationId: string,
    batchId: string,
    code: string,
    response?: Readonly<Record<string, unknown>>
  ): Promise<void> {
    const stored =
      response === undefined ? undefined : cappedResponse(response, FiscalLimits.RESPONSE_MAX_CHARS)
    await this.unit(organizationId, () =>
      this.prisma.client.fiscalContingencyBatch.updateMany({
        where: { id: batchId, organizationId, status: { notIn: [...FiscalBatchSettledStatuses] } },
        data: {
          lastError: code.slice(0, 100),
          ...(stored === undefined ? {} : { response: stored })
        }
      })
    )
  }
}
