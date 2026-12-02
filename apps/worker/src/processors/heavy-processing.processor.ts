import { Processor } from '@nestjs/bullmq'
import { type Job, UnrecoverableError } from 'bullmq'
import { z } from 'zod'

import {
  bulkLocationIdsSchema,
  bulkLocationsByConnectionSchema,
  CarrierStatusLimits,
  channelIdSchema,
  FinanceEventKind,
  FinanceSourceType,
  OriginMediaSlots,
  type OriginMediaSlot,
  shipmentPickupSchema
} from '@platform/core/domain'
import { FinancePostingService } from '@platform/core/finance-ledger'
import {
  type BulkLabelsMergeJob,
  type CancelShipmentJob,
  type EnforceRetentionJob,
  type DsrIntakeJob,
  type EraseCustomerDataJob,
  type EvaluatePickupsJob,
  type FetchInboundMediaJob,
  type FetchOriginMediaJob,
  type MediaScope,
  type PostFinanceEventJob,
  exactly,
  jobCorrelationIdSchema,
  JobNames,
  QueueNames,
  type PollShipmentStatusJob,
  type ProcessImageJob,
  type ReconcileFinanceJob,
  type ResealCredentialsJob,
  type BindSealedValuesJob,
  type SellerIndexSweepJob,
  type ProbeFiscalContingencyJob,
  type ProcessFiscalBatchJob,
  type WarnFiscalDeadlinesJob,
  type ReportFiscalContingencyJob,
  type SubmitFiscalDocumentJob,
  type ReconcileInventoryJob,
  type ReprocessCarrierEventsJob,
  type ScanFileJob,
  type SyncPickupJob,
  type VerifyLedgerChainJob
} from '@platform/core/queues'
import {
  FiscalBatchService,
  FiscalContingencyService,
  FiscalDocumentBusyError,
  FiscalDocumentsService
} from '@platform/fiscal/runtime'

import { CarrierEventReplay, type ReplayReport } from '../carriers/carrier-event-replay.service'
import { DsrIntakeWorker } from '../compliance/dsr-intake.worker'
import { CredentialsResealer } from '../credentials/credentials-resealer.service'
import { SellerIndexSweeper } from '../credentials/seller-index.sweeper'
import { BooksReconciler } from '../finance/books-reconciler.service'
import { FinanceChainChecker } from '../finance/finance-chain-checker.service'
import { FinanceReconciler } from '../finance/finance-reconciler.service'
import { FiscalReconciler } from '../finance/fiscal-reconciler.service'
import { FiscalResealer } from '../finance/fiscal-resealer.service'
import { PaidOrdersReconciler } from '../finance/paid-orders-reconciler.service'
import { InventoryReconciler } from '../inventory/inventory-reconciler.service'
import { InboundMediaFetcher } from '../media/inbound-media-fetcher.service'
import { MediaPipeline } from '../media/media-pipeline.service'
import { OriginMediaFetcher } from '../media/origin-media-fetcher.service'
import { ErasedCustomerData } from '../retention/erased-customer-data.service'
import { StoreRetentionEnforcer } from '../retention/store-retention-enforcer.service'
import { BulkLabelsRunner } from '../shipping/bulk-labels-runner.service'
import { PickupEvaluator } from '../shipping/pickup-evaluator.service'
import { PickupSyncer } from '../shipping/pickup-syncer.service'
import { ShipmentCanceller } from '../shipping/shipment-canceller.service'
import { ShipmentPoller } from '../shipping/shipment-poller.service'

import { BaseProcessor, isLastAttempt } from './base.processor'
import { JobRejectedError } from './job-rejected.error'
import { ProcessorSupport } from './processor-support'

type HeavyJob =
  | ScanFileJob
  | ProcessImageJob
  | FetchInboundMediaJob
  | FetchOriginMediaJob
  | ReconcileInventoryJob
  | ReconcileFinanceJob
  | ResealCredentialsJob
  | BindSealedValuesJob
  | SellerIndexSweepJob
  | WarnFiscalDeadlinesJob
  | VerifyLedgerChainJob
  | PollShipmentStatusJob
  | ReprocessCarrierEventsJob
  | BulkLabelsMergeJob
  | CancelShipmentJob
  | SyncPickupJob
  | EvaluatePickupsJob
  | EnforceRetentionJob
  | EraseCustomerDataJob
  | PostFinanceEventJob
  | SubmitFiscalDocumentJob
  | ReportFiscalContingencyJob
  | ProbeFiscalContingencyJob
  | ProcessFiscalBatchJob

const bulkLabelsJobSchema = exactly<BulkLabelsMergeJob>()(
  z.object({
    storeId: z.uuid(),
    jobId: z.uuid(),
    connectionId: z.uuid().optional(),
    locationIds: bulkLocationIdsSchema.optional(),
    locationsByConnection: bulkLocationsByConnectionSchema.optional(),
    pickup: shipmentPickupSchema.optional(),
    canOverridePrice: z.boolean(),
    correlationId: jobCorrelationIdSchema
  })
)
const cancelShipmentJobSchema = exactly<CancelShipmentJob>()(
  z.object({
    storeId: z.uuid(),
    shipmentId: z.uuid(),
    requestedBy: z.uuid().nullable(),
    correlationId: jobCorrelationIdSchema
  })
)
const syncPickupJobSchema = exactly<SyncPickupJob>()(
  z.object({
    storeId: z.uuid(),
    pickupId: z.uuid(),
    requestedBy: z.uuid().nullable(),
    correlationId: jobCorrelationIdSchema
  })
)
const evaluatePickupsJobSchema = exactly<EvaluatePickupsJob>()(
  z.object({ minute: z.number().int().positive(), correlationId: jobCorrelationIdSchema })
)
const originFetchJobSchema = exactly<FetchOriginMediaJob>()(
  z.object({
    storeId: z.uuid(),
    originId: z.uuid(),
    slot: z.enum(Object.values(OriginMediaSlots) as [OriginMediaSlot, ...OriginMediaSlot[]]),
    correlationId: jobCorrelationIdSchema
  })
)
const reconcileJobSchema = exactly<ReconcileInventoryJob>()(
  z.object({ storeId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const reconcileFinanceJobSchema = exactly<ReconcileFinanceJob>()(
  z.object({ organizationId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const warnFiscalDeadlinesJobSchema = exactly<WarnFiscalDeadlinesJob>()(
  z.object({ organizationId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const resealCredentialsJobSchema = exactly<ResealCredentialsJob>()(
  z.object({ organizationId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const bindSealedValuesJobSchema = exactly<BindSealedValuesJob>()(
  z.object({ organizationId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const sellerIndexSweepJobSchema = exactly<SellerIndexSweepJob>()(
  z.object({ organizationId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
export const verifyLedgerChainJobSchema = exactly<VerifyLedgerChainJob>()(
  z.object({
    organizationId: z.uuid(),
    requestedBy: z.uuid().optional(),
    correlationId: jobCorrelationIdSchema
  })
)
const postFinanceJobSchema = exactly<PostFinanceEventJob>()(
  z.object({
    organizationId: z.uuid(),
    sourceType: z.enum(FinanceSourceType),
    sourceId: z.uuid(),
    kind: z.enum(FinanceEventKind),
    occurredAt: z.iso.datetime().optional(),
    correlationId: jobCorrelationIdSchema
  })
)
const submitFiscalJobSchema = exactly<SubmitFiscalDocumentJob>()(
  z.object({
    organizationId: z.uuid(),
    documentId: z.uuid(),
    correlationId: jobCorrelationIdSchema
  })
)
const probeFiscalContingencyJobSchema = exactly<ProbeFiscalContingencyJob>()(
  z.object({
    organizationId: z.uuid(),
    contingencyId: z.uuid(),
    correlationId: jobCorrelationIdSchema
  })
)
const processFiscalBatchJobSchema = exactly<ProcessFiscalBatchJob>()(
  z.object({
    organizationId: z.uuid(),
    batchId: z.uuid(),
    correlationId: jobCorrelationIdSchema
  })
)
const reportFiscalContingencyJobSchema = exactly<ReportFiscalContingencyJob>()(
  z.object({
    organizationId: z.uuid(),
    contingencyId: z.uuid(),
    correlationId: jobCorrelationIdSchema
  })
)
const retentionJobSchema = exactly<EnforceRetentionJob>()(
  z.object({ storeId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const dsrIntakeJobSchema = exactly<DsrIntakeJob>()(
  z.object({ sealed: z.string().min(1).max(4096), correlationId: jobCorrelationIdSchema })
)
const eraseCustomerDataJobSchema = exactly<EraseCustomerDataJob>()(
  z.object({ storeId: z.uuid(), customerId: z.uuid(), correlationId: jobCorrelationIdSchema })
)
const pollJobSchema = exactly<PollShipmentStatusJob>()(
  z.object({
    storeId: z.uuid(),
    connectionId: z.uuid(),
    includeOld: z.boolean(),
    correlationId: jobCorrelationIdSchema
  })
)
const reprocessJobSchema = exactly<ReprocessCarrierEventsJob>()(
  z.object({
    storeId: z.uuid(),
    connectionId: z.uuid(),
    providerCode: z.string().min(1).max(CarrierStatusLimits.PROVIDER_CODE_MAX_LENGTH),
    requestedBy: z.uuid().optional(),
    correlationId: jobCorrelationIdSchema
  })
)
// A scan and the variants of an image take the same job. Its database work is the context of a store, or of the person for an avatar
// (a picture of a person has no store): exactly one of the two is required, and nothing is looked up when it is missing.
const mediaJobSchema = z
  .object({
    mediaId: z.uuid(),
    storeId: z.uuid().optional(),
    userId: z.uuid().optional(),
    correlationId: jobCorrelationIdSchema
  })
  .refine(job => (job.storeId === undefined) !== (job.userId === undefined), {
    message: 'a media job names a store or a person, and only one'
  })
// The same keys as the job type, checked when it is compiled: zod drops what it is not told about
const fetchJobSchema = exactly<FetchInboundMediaJob>()(
  z.object({
    messageId: z.uuid(),
    index: z.number().int().min(0),
    storeId: z.uuid(),
    pluginId: channelIdSchema,
    connectionId: z.string().min(1),
    mediaRef: z.string().min(1),
    // The id the web widget chose; the fetcher decides whether it may be used
    mediaId: z.string().optional(),
    contentType: z.string(),
    filename: z.string().nullable(),
    correlationId: jobCorrelationIdSchema
  })
)

// The worker half of a file: fetch what a customer sent, scan it, then make the variants of a clean
// image. One processor for the queue, told apart by the name of the job.
@Processor(QueueNames.HEAVY_PROCESSING, { concurrency: 2 })
export class HeavyProcessingProcessor extends BaseProcessor<HeavyJob> {
  constructor(
    support: ProcessorSupport,
    private readonly pipeline: MediaPipeline,
    private readonly fetcher: InboundMediaFetcher,
    private readonly originFetcher: OriginMediaFetcher,
    private readonly reconciler: InventoryReconciler,
    private readonly poller: ShipmentPoller,
    private readonly carrierReplay: CarrierEventReplay,
    private readonly bulkLabels: BulkLabelsRunner,
    private readonly canceller: ShipmentCanceller,
    private readonly pickupSyncer: PickupSyncer,
    private readonly pickupEvaluator: PickupEvaluator,
    private readonly retention: StoreRetentionEnforcer,
    private readonly erasedData: ErasedCustomerData,
    private readonly dsrIntake: DsrIntakeWorker,
    private readonly financePosting: FinancePostingService,
    private readonly financeReconciler: FinanceReconciler,
    private readonly booksReconciler: BooksReconciler,
    private readonly paidOrdersReconciler: PaidOrdersReconciler,
    private readonly financeChain: FinanceChainChecker,
    private readonly fiscalReconciler: FiscalReconciler,
    private readonly fiscalResealer: FiscalResealer,
    private readonly fiscalDocuments: FiscalDocumentsService,
    private readonly fiscalContingencies: FiscalContingencyService,
    private readonly fiscalBatches: FiscalBatchService,
    private readonly credentialsResealer: CredentialsResealer,
    private readonly sellerIndex: SellerIndexSweeper
  ) {
    super(QueueNames.HEAVY_PROCESSING, support)
  }

  // Steps that do not hide each other: each runs whatever the others did, and a failure rejects the job so the queue asks again (they are
  // idempotent). One failure is itself; more are all of them, so no cause is lost.
  private async runEach(
    job: Job<HeavyJob>,
    steps: ReadonlyArray<() => Promise<unknown>>,
    message: string
  ): Promise<void> {
    const failures: Error[] = []
    for (const step of steps) {
      try {
        // An organization deleted after the job was queued has nothing left to do: the step is done, not retried
        await this.skipIfGone(job, step)
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)))
      }
    }
    const [only] = failures
    if (only !== undefined && failures.length === 1) throw only
    if (failures.length > 1) throw new AggregateError(failures, message)
  }

  protected async handle(job: Job<HeavyJob>): Promise<void> {
    if (job.name === JobNames.FETCH_INBOUND_MEDIA) {
      const fetch = fetchJobSchema.safeParse(job.data)
      // The job crossed Redis: what does not fit now will not fit when it is tried again
      if (!fetch.success) throw new JobRejectedError('the fetch job does not fit its schema')
      // A store deleted after the job was queued is a file with nothing left to do
      return this.skipIfGone(job, () => this.fetcher.fetch(fetch.data, isLastAttempt(job)))
    }
    if (job.name === JobNames.FETCH_ORIGIN_MEDIA) {
      const fetch = originFetchJobSchema.safeParse(job.data)
      if (!fetch.success) throw new JobRejectedError('the fetch job does not fit its schema')
      return this.skipIfGone(job, () => this.originFetcher.fetch(fetch.data))
    }
    if (job.name === JobNames.RECONCILE_INVENTORY) {
      const reconcile = reconcileJobSchema.safeParse(job.data)
      if (!reconcile.success)
        throw new JobRejectedError('the reconcile job does not fit its schema')
      // The reconciler opens a context of the store for each read and each item (a failed item is caught and must not abort the rest)
      await this.reconciler.reconcileStore(reconcile.data.storeId)
      return
    }
    if (job.name === JobNames.RECONCILE_FINANCE) {
      const reconcile = reconcileFinanceJobSchema.safeParse(job.data)
      if (!reconcile.success) {
        throw new JobRejectedError('the finance reconcile job does not fit its schema')
      }
      // The checks do not hide each other: each runs whatever the others did, and the first failure rejects the job so the queue asks
      // again (both are idempotent)
      const failures: Error[] = []
      for (const check of [
        this.financeReconciler,
        this.booksReconciler,
        this.paidOrdersReconciler,
        this.fiscalReconciler,
        this.fiscalResealer
      ]) {
        try {
          // An organization deleted after the job was queued has nothing left to check: the job is done, not retried
          await this.skipIfGone(job, () => check.reconcile(reconcile.data.organizationId))
        } catch (error) {
          failures.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      // One failure is itself; two are both, so neither cause is lost
      const [only] = failures
      if (only !== undefined && failures.length === 1) throw only
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          'the checks of the books, of its read-only findings, of the paid orders, of the fiscal documents and of the key failed'
        )
      }
      return
    }
    if (job.name === JobNames.WARN_FISCAL_DEADLINES) {
      const warn = warnFiscalDeadlinesJobSchema.safeParse(job.data)
      if (!warn.success) {
        throw new JobRejectedError('the fiscal windows job does not fit its schema')
      }
      // The windows do not hide each other: each look runs whatever the other did, and a failure rejects the job so the queue asks again (the
      // marks are conditional updates, so asking again never tells the person twice)
      const failures: Error[] = []
      for (const look of [
        (organizationId: string, now: Date) =>
          this.fiscalDocuments.warnRejectionDeadlines(organizationId, now),
        (organizationId: string, now: Date) =>
          this.fiscalContingencies.warnWindows(organizationId, now)
      ]) {
        try {
          // An organization deleted after the job was queued has nothing left to look at: the job is done, not retried
          await this.skipIfGone(job, () => look(warn.data.organizationId, new Date()))
        } catch (error) {
          failures.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      const [only] = failures
      if (only !== undefined && failures.length === 1) throw only
      if (failures.length > 1) {
        throw new AggregateError(failures, 'the look at the fiscal windows failed')
      }
      return
    }
    if (job.name === JobNames.RESEAL_CREDENTIALS) {
      const reseal = resealCredentialsJobSchema.safeParse(job.data)
      if (!reseal.success) {
        throw new JobRejectedError('the re-seal job does not fit its schema')
      }
      // An organization deleted after the job was queued has nothing left to seal: the job is done, not retried
      // The credentials and the fiscal values of an organization with no books
      await this.runEach(
        job,
        [
          () => this.credentialsResealer.reconcile(reseal.data.organizationId),
          () => this.fiscalResealer.reconcileWithoutBooks(reseal.data.organizationId)
        ],
        'the re-seal of the credentials and of the fiscal values failed'
      )
      return
    }
    if (job.name === JobNames.BIND_SEALED_VALUES) {
      const bind = bindSealedValuesJobSchema.safeParse(job.data)
      if (!bind.success) {
        throw new JobRejectedError('the sealed binding job does not fit its schema')
      }
      // An organization deleted after the job was queued has nothing left to bind: the job is done, not retried
      const steps = [() => this.credentialsResealer.bind(bind.data.organizationId)]
      // With a previous key held the re-seal of 04:45 already swept the fiscal values (and bound them): once a night
      if (!this.credentialsResealer.enabled) {
        steps.push(() => this.fiscalResealer.bindWithoutBooks(bind.data.organizationId))
      }
      await this.runEach(
        job,
        steps,
        'the binding of the credentials and of the fiscal values failed'
      )
      return
    }
    if (job.name === JobNames.SELLER_INDEX_SWEEP) {
      const sweep = sellerIndexSweepJobSchema.safeParse(job.data)
      if (!sweep.success) {
        throw new JobRejectedError('the seller index job does not fit its schema')
      }
      // An organization deleted after the job was queued has no purchases left to index: the job is done, not retried
      await this.skipIfGone(job, () => this.sellerIndex.reconcile(sweep.data.organizationId))
      return
    }
    if (job.name === JobNames.VERIFY_LEDGER_CHAIN) {
      const verify = verifyLedgerChainJobSchema.safeParse(job.data)
      if (!verify.success) {
        throw new JobRejectedError('the chain check job does not fit its schema')
      }
      // A break is an incident the check records and returns; only an error of the infrastructure rejects, and the queue asks again
      await this.financeChain.check(verify.data.organizationId, new Date(), verify.data.requestedBy)
      return
    }
    if (job.name === JobNames.SUBMIT_FISCAL_DOCUMENT) {
      const submit = submitFiscalJobSchema.safeParse(job.data)
      if (!submit.success) throw new JobRejectedError('the fiscal job does not fit its schema')
      // Throws when the provider did not answer, so the queue tries again with its backoff; a decision (accepted, rejected) returns
      try {
        await this.skipIfGone(job, () =>
          this.fiscalDocuments.submit(submit.data.organizationId, submit.data.documentId)
        )
      } catch (error) {
        // The last attempt: nobody retries it after this, so a person is told. The original error stays the one the queue sees.
        if (isLastAttempt(job)) {
          // Never throws (it logs its own failure): the original error stays the one the queue sees
          await this.fiscalDocuments.reportExhausted(
            submit.data.organizationId,
            submit.data.documentId,
            error instanceof FiscalDocumentBusyError
          )
        }
        throw error
      }
      return
    }
    if (job.name === JobNames.PROBE_FISCAL_CONTINGENCY) {
      const probe = probeFiscalContingencyJobSchema.safeParse(job.data)
      if (!probe.success) throw new JobRejectedError('the probe job does not fit its schema')
      // An organization deleted since the job was queued has no contingency to probe; the scheduler is removed by the service when the
      // contingency is no longer open
      await this.skipIfGone(job, () =>
        this.fiscalContingencies.probe(probe.data.organizationId, probe.data.contingencyId)
      )
      return
    }
    if (job.name === JobNames.PROCESS_FISCAL_BATCH) {
      const step = processFiscalBatchJobSchema.safeParse(job.data)
      if (!step.success) throw new JobRejectedError('the lot job does not fit its schema')
      // Throws when the authority did not answer or refused the lot, so the queue asks again with its backoff; a step that went forward returns
      // (the next one is a job of its own)
      await this.skipIfGone(job, () =>
        this.fiscalBatches.process(step.data.organizationId, step.data.batchId)
      )
      return
    }
    if (job.name === JobNames.REPORT_FISCAL_CONTINGENCY) {
      const report = reportFiscalContingencyJobSchema.safeParse(job.data)
      if (!report.success) {
        throw new JobRejectedError('the contingency job does not fit its schema')
      }
      // Throws when the authority did not answer, so the queue tries again with its backoff; a decision (taken, refused) returns
      try {
        await this.skipIfGone(job, () =>
          this.fiscalContingencies.report(report.data.organizationId, report.data.contingencyId)
        )
      } catch (error) {
        // The last attempt: nobody asks again by itself, so a person is told. The original error stays the one the queue sees.
        if (isLastAttempt(job)) {
          await this.fiscalContingencies.reportExhausted(
            report.data.organizationId,
            report.data.contingencyId
          )
        }
        throw error
      }
      return
    }
    if (job.name === JobNames.POST_FINANCE_EVENT) {
      const post = postFinanceJobSchema.safeParse(job.data)
      if (!post.success) throw new JobRejectedError('the posting job does not fit its schema')
      // A failure of the books is recorded for a person and returns; only an error of the infrastructure rejects, and the queue asks again
      try {
        await this.financePosting.post(post.data)
      } catch (error) {
        // The last attempt of an error of the infrastructure: the source goes on the list of failures instead of the dead-letter queue
        if (isLastAttempt(job)) {
          // The same database may be what failed: the original error stays the one the queue sees
          await this.financePosting.markUnposted(post.data).catch(() => undefined)
        }
        throw error
      }
      return
    }
    if (job.name === JobNames.ENFORCE_RETENTION) {
      const enforce = retentionJobSchema.safeParse(job.data)
      if (!enforce.success) throw new JobRejectedError('the retention job does not fit its schema')
      // Rejects when a category failed (after the others ran): the queue asks again and finds what is left
      await this.skipIfGone(job, () => this.retention.enforce(enforce.data.storeId))
      return
    }
    if (job.name === JobNames.DSR_INTAKE) {
      const intake = dsrIntakeJobSchema.safeParse(job.data)
      if (!intake.success)
        throw new JobRejectedError('the data request job does not fit its schema')
      await this.dsrIntake.handle(intake.data.sealed)
      return
    }
    if (job.name === JobNames.ERASE_CUSTOMER_DATA) {
      const erase = eraseCustomerDataJobSchema.safeParse(job.data)
      if (!erase.success) throw new JobRejectedError('the erasure job does not fit its schema')
      await this.skipIfGone(job, async () => {
        const report = await this.erasedData.clear(erase.data.storeId, erase.data.customerId)
        // Something is left (a bucket that failed, a run that hit its cap): the queue asks again, and the daily sweep after it
        if (!report.cleared && !report.skipped)
          throw new Error('the data of the erased customer is not all cleared yet')
      })
      return
    }
    if (job.name === JobNames.POLL_SHIPMENT_STATUS) {
      const poll = pollJobSchema.safeParse(job.data)
      if (!poll.success) throw new JobRejectedError('the poll job does not fit its schema')
      await this.skipIfGone(job, () =>
        this.poller.poll(poll.data.storeId, poll.data.connectionId, {
          includeOld: poll.data.includeOld
        })
      )
      return
    }
    if (job.name === JobNames.BULK_LABELS_MERGE) {
      const bulk = bulkLabelsJobSchema.safeParse(job.data)
      if (!bulk.success) throw new JobRejectedError('the bulk labels job does not fit its schema')
      // The last attempt that ends on a fault closes the run as failed; an earlier one is repeated and finds what it made
      await this.skipIfGone(job, () => this.bulkLabels.run(bulk.data, isLastAttempt(job)))
      return
    }
    if (job.name === JobNames.CANCEL_SHIPMENT) {
      const cancel = cancelShipmentJobSchema.safeParse(job.data)
      if (!cancel.success) throw new JobRejectedError('the void job does not fit its schema')
      // Rejects while the carrier does not answer (the queue asks again); the last attempt closes the void as failed
      await this.skipIfGone(job, () => this.canceller.run(cancel.data, isLastAttempt(job)))
      return
    }
    if (job.name === JobNames.EVALUATE_PICKUPS) {
      const evaluate = evaluatePickupsJobSchema.safeParse(job.data)
      if (!evaluate.success) {
        throw new JobRejectedError('the pickup evaluation job does not fit its schema')
      }
      await this.pickupEvaluator.run(evaluate.data)
      return
    }
    if (job.name === JobNames.SYNC_PICKUP) {
      const sync = syncPickupJobSchema.safeParse(job.data)
      if (!sync.success) throw new JobRejectedError('the pickup job does not fit its schema')
      // Rejects while the carrier does not answer (the queue asks again); the last attempt ends the pickup as failed
      await this.skipIfGone(job, () => this.pickupSyncer.run(sync.data, isLastAttempt(job)))
      return
    }
    if (job.name === JobNames.REPROCESS_CARRIER_EVENTS) {
      const reprocess = reprocessJobSchema.safeParse(job.data)
      if (!reprocess.success) {
        throw new JobRejectedError('the carrier replay job does not fit its schema')
      }
      const replayed: { report?: ReplayReport } = {}
      await this.skipIfGone(job, async () => {
        replayed.report = await this.carrierReplay.reprocess(reprocess.data)
      })
      // A store that was deleted meanwhile: the job is done
      const { report } = replayed
      if (report === undefined) return
      // Lines that failed or could not be confirmed stay as they were, and the job is asked again: finishing it as a success would
      // leave them kept for good (and a re-sent event of theirs would be taken for a twin)
      if (report.failed + report.unconfirmed > 0) {
        throw new Error('some kept carrier events could not be replayed yet')
      }
      return
    }
    const parsed = mediaJobSchema.safeParse(job.data)
    if (!parsed.success) throw new JobRejectedError('the media job does not fit its schema')

    const { mediaId } = parsed.data
    const { storeId, userId } = parsed.data
    const scope: MediaScope | null =
      storeId !== undefined ? { storeId } : userId !== undefined ? { userId } : null
    if (scope === null) throw new UnrecoverableError('the media job has no store and no person')
    switch (job.name) {
      case JobNames.SCAN_FILE:
        return this.skipIfGone(job, () => this.pipeline.scan(mediaId, scope, isLastAttempt(job)))
      case JobNames.PROCESS_IMAGE:
        return this.skipIfGone(job, () => this.pipeline.processImage(mediaId, scope))
      default:
        throw new UnrecoverableError('the heavy-processing queue does not know this job')
    }
  }
}
