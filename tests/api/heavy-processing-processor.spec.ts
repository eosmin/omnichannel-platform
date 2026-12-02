import { UnrecoverableError } from 'bullmq'

import { JobContextGoneError } from '@platform/core/database'
import { ChannelIds } from '@platform/core/domain'
import { JobNames } from '@platform/core/queues'

import type { HeavyProcessingProcessor } from '../../apps/worker/src/processors/heavy-processing.processor'
import type { ProcessorSupport } from '../../apps/worker/src/processors/processor-support'
import { heavyProcessor } from '../helpers/heavy-processor'

type ProcessorJob = Parameters<HeavyProcessingProcessor['process']>[0]

describe('HeavyProcessingProcessor', () => {
  const fetch = jest.fn().mockResolvedValue(undefined)
  const scan = jest.fn().mockResolvedValue(undefined)
  const processImage = jest.fn().mockResolvedValue(undefined)
  const reconcileStore = jest.fn().mockResolvedValue(undefined)
  const poll = jest.fn().mockResolvedValue(undefined)
  const clean = { read: 1, applied: 1, stored: 0, left: 0, unconfirmed: 0, failed: 0 }
  const reprocess = jest.fn().mockResolvedValue(clean)
  const runBulk = jest.fn().mockResolvedValue(undefined)
  const runVoid = jest.fn().mockResolvedValue('cancelled')
  const runPickup = jest.fn().mockResolvedValue(undefined)
  const evaluatePickups = jest.fn().mockResolvedValue(null)
  const enforceRetention = jest.fn().mockResolvedValue(undefined)
  const clearErased = jest.fn().mockResolvedValue({ cleared: true })
  const handleDsrIntake = jest.fn().mockResolvedValue('created')
  const postFinance = jest.fn().mockResolvedValue({ outcome: 'posted' })
  const reconcileFinance = jest.fn().mockResolvedValue(undefined)
  const reconcileBooks = jest.fn().mockResolvedValue(undefined)
  const reconcilePaidOrders = jest.fn().mockResolvedValue(undefined)
  const reconcileFiscal = jest.fn().mockResolvedValue(undefined)
  const resealFiscal = jest.fn().mockResolvedValue(undefined)
  const resealFiscalWithoutBooks = jest.fn().mockResolvedValue(undefined)
  const bindFiscalWithoutBooks = jest.fn().mockResolvedValue(undefined)
  const rotating = { previousKey: false }
  const resealCredentials = jest.fn().mockResolvedValue(undefined)
  const bindSealed = jest.fn().mockResolvedValue(undefined)
  const indexSellers = jest.fn().mockResolvedValue(undefined)
  const checkChain = jest.fn().mockResolvedValue(undefined)
  const submitFiscal = jest.fn().mockResolvedValue(undefined)
  const warnRejections = jest.fn().mockResolvedValue(0)
  const warnContingencyWindows = jest.fn().mockResolvedValue(0)
  const reportContingency = jest.fn().mockResolvedValue('reported')
  const reportContingencyExhausted = jest.fn().mockResolvedValue(undefined)
  const probeContingency = jest.fn().mockResolvedValue('waiting')
  const processBatch = jest.fn().mockResolvedValue('nothing')
  const subjectGone = jest.fn()
  const support = {
    subjectGone,
    run: (_queue: string, current: ProcessorJob, work: (job: ProcessorJob) => Promise<void>) =>
      work(current)
  } as unknown as ProcessorSupport // test double: runs the work with no metrics
  const processor = heavyProcessor({
    ProcessorSupport: support,
    MediaPipeline: { scan, processImage }, // the pipeline: what it is handed (the file and its owner) is what is tested
    InboundMediaFetcher: { fetch }, // the inbound fetcher: what it is handed is what is tested
    InventoryReconciler: { reconcileStore }, // the reconciler of the stock: what it is handed is what is tested
    ShipmentPoller: { poll }, // the poller of the carriers: what it is handed is what is tested
    CarrierEventReplay: { reprocess }, // the replay of carrier events: what it is handed is what is tested
    BulkLabelsRunner: { run: runBulk }, // the bulk labels: what it is handed is what is tested
    ShipmentCanceller: { run: runVoid }, // the void of a guide: what it is handed is what is tested
    PickupSyncer: { run: runPickup }, // the pickup sync: what it is handed is what is tested
    PickupEvaluator: { run: evaluatePickups }, // the pickup evaluation: what it is handed is what is tested
    StoreRetentionEnforcer: { enforce: enforceRetention }, // the nightly retention of a store: what it is handed is what is tested
    ErasedCustomerData: { clear: clearErased }, // the clearing of the data of an erased customer: what it is handed is what is tested
    DsrIntakeWorker: { handle: handleDsrIntake }, // the intake of a public data request: what it is handed is what is tested
    FinancePostingService: { post: postFinance }, // the automatic entries of the books: what it is handed is what is tested
    FinanceReconciler: { reconcile: reconcileFinance }, // the daily check of the books: what it is handed is what is tested
    BooksReconciler: { reconcile: reconcileBooks }, // the read-only checks of the books: what it is handed is what is tested
    PaidOrdersReconciler: { reconcile: reconcilePaidOrders }, // the check of the orders paid with no entry: what it is handed is what is tested
    FinanceChainChecker: { check: checkChain }, // the weekly check of the chain: what it is handed is what is tested
    FiscalReconciler: { reconcile: reconcileFiscal }, // the daily check of the fiscal documents: what it is handed is what is tested
    FiscalResealer: {
      reconcile: resealFiscal,
      reconcileWithoutBooks: resealFiscalWithoutBooks,
      bindWithoutBooks: bindFiscalWithoutBooks
    }, // the re-seal of a rotation of the key: what it is handed is what is tested
    FiscalDocumentsService: { submit: submitFiscal, warnRejectionDeadlines: warnRejections }, // the fiscal documents: what it is handed is what is tested
    FiscalContingencyService: {
      report: reportContingency,
      reportExhausted: reportContingencyExhausted,
      warnWindows: warnContingencyWindows,
      probe: probeContingency
    }, // the contingency of the issuer: what it is handed is what is tested
    FiscalBatchService: { process: processBatch }, // the lots of a reported contingency: what it is handed is what is tested
    CredentialsResealer: {
      reconcile: resealCredentials,
      bind: bindSealed,
      get enabled() {
        return rotating.previousKey
      }
    }, // the re-seal of the sealed credentials of a rotation of the key: what it is handed is what is tested
    SellerIndexSweeper: { reconcile: indexSellers } // the blind index of the sellers of the purchases from an excluded subject: what it is handed is what is tested
  })

  const base = {
    messageId: '2d307c85-af40-4e6f-9c63-2c3d4e5f6071',
    index: 0,
    storeId: '0b1f5a63-8d2e-4c4d-9a41-0a1b2c3d4e5f',
    pluginId: ChannelIds.WEB_WIDGET,
    connectionId: 'conn',
    mediaRef: 'ref',
    contentType: 'image/jpeg',
    filename: 'a.jpg'
  }
  // What the queue stores is JSON: the worker reads the job that crossed Redis
  const run = (data: unknown): Promise<void> =>
    processor.process({
      name: JobNames.FETCH_INBOUND_MEDIA,
      data: JSON.parse(JSON.stringify(data)) as unknown,
      attemptsMade: 0,
      opts: { attempts: 5 }
    } as unknown as ProcessorJob)

  beforeEach(() => {
    fetch.mockClear()
    reconcileStore.mockClear()
    poll.mockClear()
    reprocess.mockClear()
    runBulk.mockClear()
    runVoid.mockClear()
    runPickup.mockClear()
    evaluatePickups.mockClear()
    enforceRetention.mockClear()
    clearErased.mockClear()
    handleDsrIntake.mockClear()
  })

  it('hands the inbound media job to the fetcher with the id the widget chose for the file', async () => {
    const data = {
      ...base,
      mediaId: '4f529ea7-c162-4081-9e85-4e5f60718293',
      correlationId: 'req-1'
    }

    await run(data)

    expect(fetch).toHaveBeenCalledWith(data, false)
  })

  it('hands over a job with no chosen id as it came, with no key invented', async () => {
    await run(base)

    const [handed] = fetch.mock.calls[0] as [Record<string, unknown>]
    expect(Object.keys(handed).sort()).toEqual(Object.keys(base).sort())
  })

  it.each([
    ['a negative place', { ...base, index: -1 }],
    ['a message that is no id', { ...base, messageId: 'x' }]
  ])('refuses for good a job with %s', async (_name, data) => {
    await expect(run(data)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(fetch).not.toHaveBeenCalled()
  })

  describe('the hourly look at the fiscal windows (D14b)', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const warn = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.WARN_FISCAL_DEADLINES,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 2 }
      } as unknown as ProcessorJob)

    it('hands the organization to both looks, with the instant of the run', async () => {
      warnRejections.mockClear()
      warnContingencyWindows.mockClear()
      await warn({ organizationId: ORG_ID })
      expect(warnRejections).toHaveBeenCalledWith(ORG_ID, expect.any(Date))
      expect(warnContingencyWindows).toHaveBeenCalledWith(ORG_ID, expect.any(Date))
    })

    it('looks at the contingencies even when the refused documents failed, and rejects the job', async () => {
      warnContingencyWindows.mockClear()
      warnRejections.mockRejectedValueOnce(new Error('the database blinked'))
      await expect(warn({ organizationId: ORG_ID })).rejects.toThrow('the database blinked')
      expect(warnContingencyWindows).toHaveBeenCalledWith(ORG_ID, expect.any(Date))
    })

    it('keeps both causes when both looks failed', async () => {
      warnRejections.mockRejectedValueOnce(new Error('first'))
      warnContingencyWindows.mockRejectedValueOnce(new Error('second'))
      const error = await warn({ organizationId: ORG_ID }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors.map((cause: Error) => cause.message)).toEqual([
        'first',
        'second'
      ])
    })

    it('refuses what is not an organization, and does not ask again', async () => {
      warnRejections.mockClear()
      await expect(warn({ organizationId: 'mine' })).rejects.toBeInstanceOf(UnrecoverableError)
      await expect(warn({})).rejects.toBeInstanceOf(UnrecoverableError)
      expect(warnRejections).not.toHaveBeenCalled()
    })
  })

  describe('post-finance-event jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const ORDER_ID = '1d307c85-af40-4e6f-9c63-2c3d4e5f6071'
    const post = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.POST_FINANCE_EVENT,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    it('hands the source and the event to the posting service, nothing else', async () => {
      await post({
        organizationId: ORG_ID,
        sourceType: 'order',
        sourceId: ORDER_ID,
        kind: 'sale',
        occurredAt: '2026-11-16T18:00:00.000Z'
      })
      expect(postFinance).toHaveBeenCalledWith({
        organizationId: ORG_ID,
        sourceType: 'order',
        sourceId: ORDER_ID,
        kind: 'sale',
        occurredAt: '2026-11-16T18:00:00.000Z'
      })
    })

    it.each([
      ['an event that does not exist', { kind: 'refund' }],
      ['a source that does not exist', { sourceType: 'invoice' }],
      ['a source that is not an id', { sourceId: 'all' }],
      ['an organization that is not an id', { organizationId: 'mine' }]
    ])('refuses %s, and does not ask again', async (_label, patch) => {
      postFinance.mockClear()
      await expect(
        post({
          organizationId: ORG_ID,
          sourceType: 'order',
          sourceId: ORDER_ID,
          kind: 'sale',
          ...patch
        })
      ).rejects.toBeInstanceOf(UnrecoverableError)
      expect(postFinance).not.toHaveBeenCalled()
    })
  })

  describe('submit-fiscal-document jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const DOCUMENT_ID = '2d307c85-af40-4e6f-9c63-2c3d4e5f6071'
    const submit = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.SUBMIT_FISCAL_DOCUMENT,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 6 }
      } as unknown as ProcessorJob)

    it('hands the organization and the document to the lifecycle, nothing else', async () => {
      submitFiscal.mockClear()
      await submit({ organizationId: ORG_ID, documentId: DOCUMENT_ID, correlationId: 'c' })
      expect(submitFiscal).toHaveBeenCalledWith(ORG_ID, DOCUMENT_ID)
    })

    it('drops what the job should never carry, an amount or the receiver', async () => {
      submitFiscal.mockClear()
      await submit({
        organizationId: ORG_ID,
        documentId: DOCUMENT_ID,
        totalCents: 1,
        receiver: { taxId: 'x' }
      })
      expect(submitFiscal).toHaveBeenCalledWith(ORG_ID, DOCUMENT_ID)
    })

    it('lets the error of a provider that did not answer reach the queue, which asks again', async () => {
      submitFiscal.mockRejectedValueOnce(new Error('the fiscal provider did not answer'))
      await expect(
        submit({ organizationId: ORG_ID, documentId: DOCUMENT_ID })
      ).rejects.not.toBeInstanceOf(UnrecoverableError)
    })

    it.each([
      ['a document that is not an id', { documentId: 'all' }],
      ['an organization that is not an id', { organizationId: 'mine' }]
    ])('refuses %s, and does not ask again', async (_label, patch) => {
      submitFiscal.mockClear()
      await expect(
        submit({ organizationId: ORG_ID, documentId: DOCUMENT_ID, ...patch })
      ).rejects.toBeInstanceOf(UnrecoverableError)
      expect(submitFiscal).not.toHaveBeenCalled()
    })
  })

  describe('reseal-credentials jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const reseal = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.RESEAL_CREDENTIALS,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('hands the organization to the re-seal of the credentials and of the fiscal values with no books', async () => {
      resealCredentials.mockClear()
      resealFiscalWithoutBooks.mockClear()
      await reseal({ organizationId: ORG_ID })
      expect(resealCredentials).toHaveBeenCalledWith(ORG_ID)
      expect(resealFiscalWithoutBooks).toHaveBeenCalledWith(ORG_ID)
      expect(resealFiscal).not.toHaveBeenCalledWith(ORG_ID)
    })

    it('sweeps the fiscal values although the credentials failed, and rejects with both failures', async () => {
      resealFiscalWithoutBooks.mockClear()
      resealCredentials.mockRejectedValueOnce(new Error('credentials'))
      await expect(reseal({ organizationId: ORG_ID })).rejects.toThrow('credentials')
      expect(resealFiscalWithoutBooks).toHaveBeenCalledWith(ORG_ID)

      resealCredentials.mockRejectedValueOnce(new Error('credentials'))
      resealFiscalWithoutBooks.mockRejectedValueOnce(new Error('fiscal'))
      await expect(reseal({ organizationId: ORG_ID })).rejects.toBeInstanceOf(AggregateError)
    })

    it('lets the failure of the re-seal reach the queue, so that it is tried again', async () => {
      resealCredentials.mockRejectedValueOnce(new Error('2 sealed values were not sealed again'))
      await expect(reseal({ organizationId: ORG_ID })).rejects.toThrow('not sealed again')
      expect(resealCredentials).toHaveBeenLastCalledWith(ORG_ID)
    })

    it('rejects, without a retry, a job that is not an organization id', async () => {
      resealCredentials.mockClear()
      await expect(reseal({ organizationId: 'not-an-id' })).rejects.toBeInstanceOf(
        UnrecoverableError
      )
      expect(resealCredentials).not.toHaveBeenCalled()
    })
  })

  describe('bind-sealed-values jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const bind = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.BIND_SEALED_VALUES,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it.each([
      [false, 1],
      [true, 0]
    ])(
      'with a previous key %s, binds the fiscal values with no books %i times: the re-seal of the night has them otherwise',
      async (previousKey, times) => {
        rotating.previousKey = previousKey
        bindFiscalWithoutBooks.mockClear()
        await bind({ organizationId: ORG_ID })
        expect(bindFiscalWithoutBooks).toHaveBeenCalledTimes(times)
        rotating.previousKey = false
      }
    )

    it('binds the fiscal values although the binding of the credentials failed, and rejects with the failures', async () => {
      bindFiscalWithoutBooks.mockClear()
      bindSealed.mockRejectedValueOnce(new Error('credentials'))
      await expect(bind({ organizationId: ORG_ID })).rejects.toThrow('credentials')
      expect(bindFiscalWithoutBooks).toHaveBeenCalledWith(ORG_ID)

      bindSealed.mockRejectedValueOnce(new Error('credentials'))
      bindFiscalWithoutBooks.mockRejectedValueOnce(new Error('fiscal'))
      await expect(bind({ organizationId: ORG_ID })).rejects.toBeInstanceOf(AggregateError)
    })

    it('completes, without a retry, when the organization was deleted after the job was queued', async () => {
      subjectGone.mockClear()
      bindSealed.mockRejectedValueOnce(new JobContextGoneError('gone'))
      bindFiscalWithoutBooks.mockRejectedValueOnce(new JobContextGoneError('gone'))
      await expect(bind({ organizationId: ORG_ID })).resolves.toBeUndefined()

      resealCredentials.mockRejectedValueOnce(new JobContextGoneError('gone'))
      resealFiscalWithoutBooks.mockRejectedValueOnce(new JobContextGoneError('gone'))
      await expect(
        processor.process({
          name: JobNames.RESEAL_CREDENTIALS,
          data: { organizationId: ORG_ID },
          attemptsMade: 0,
          opts: { attempts: 3 }
        } as unknown as ProcessorJob)
      ).resolves.toBeUndefined()
      expect(subjectGone).toHaveBeenCalledTimes(4)
    })

    it('hands the organization to the binding of the sealed values', async () => {
      bindSealed.mockClear()
      await bind({ organizationId: ORG_ID })
      expect(bindSealed).toHaveBeenCalledWith(ORG_ID)
      expect(resealCredentials).not.toHaveBeenCalledWith(ORG_ID, expect.anything())
    })

    it('rejects, without a retry, a job that is not an organization id', async () => {
      bindSealed.mockClear()
      await expect(bind({ organizationId: 'not-an-id' })).rejects.toBeInstanceOf(UnrecoverableError)
      expect(bindSealed).not.toHaveBeenCalled()
    })
  })

  describe('seller-index-sweep jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const sweep = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.SELLER_INDEX_SWEEP,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('hands the organization to the sweep of the seller index, nothing else', async () => {
      indexSellers.mockClear()
      await sweep({ organizationId: ORG_ID })
      expect(indexSellers).toHaveBeenCalledWith(ORG_ID)
    })

    it('lets the failure of the sweep reach the queue, so that it is tried again', async () => {
      indexSellers.mockRejectedValueOnce(new Error('1 sellers were not indexed'))
      await expect(sweep({ organizationId: ORG_ID })).rejects.toThrow('not indexed')
    })

    it('rejects, without a retry, a job that is not an organization id', async () => {
      indexSellers.mockClear()
      await expect(sweep({ organizationId: 'not-an-id' })).rejects.toBeInstanceOf(
        UnrecoverableError
      )
      expect(indexSellers).not.toHaveBeenCalled()
    })
  })

  describe('reconcile-finance jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const reconcile = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.RECONCILE_FINANCE,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    it('hands the organization to the check of the books, nothing else', async () => {
      reconcileFinance.mockClear()
      await reconcile({ organizationId: ORG_ID })
      expect(reconcileFinance).toHaveBeenCalledWith(ORG_ID)
    })

    it('checks the fiscal documents of the same organization after the books, and only then', async () => {
      const order: string[] = []
      reconcileFinance.mockImplementationOnce(() => {
        order.push('books')
        return Promise.resolve(undefined)
      })
      reconcileFiscal.mockImplementationOnce(() => {
        order.push('fiscal')
        return Promise.resolve(undefined)
      })
      await reconcile({ organizationId: ORG_ID })
      expect(order).toEqual(['books', 'fiscal'])
      expect(reconcileFiscal).toHaveBeenLastCalledWith(ORG_ID)
    })

    it('re-seals the fiscal values of the organization last, and even when the other checks failed', async () => {
      const order: string[] = []
      reconcileFiscal.mockImplementationOnce(() => {
        order.push('fiscal')
        return Promise.resolve(undefined)
      })
      resealFiscal.mockImplementationOnce(() => {
        order.push('reseal')
        return Promise.resolve(undefined)
      })
      await reconcile({ organizationId: ORG_ID })
      expect(order).toEqual(['fiscal', 'reseal'])
      expect(resealFiscal).toHaveBeenLastCalledWith(ORG_ID)
      resealFiscal.mockClear()
      reconcileFiscal.mockRejectedValueOnce(new Error('the queue blinked'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow('the queue blinked')
      expect(resealFiscal).toHaveBeenCalledWith(ORG_ID)
      // A value that was not sealed again rejects the job: the previous key cannot be retired yet
      resealFiscal.mockRejectedValueOnce(new Error('values were not sealed again'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow(
        'values were not sealed again'
      )
    })

    it('hands the organization to the read-only checks of the books, and a failure of theirs does not hide the other checks', async () => {
      reconcileBooks.mockClear()
      reconcileFinance.mockClear()
      reconcileFiscal.mockClear()
      await reconcile({ organizationId: ORG_ID })
      expect(reconcileBooks).toHaveBeenCalledWith(ORG_ID)
      reconcileBooks.mockRejectedValueOnce(new Error('the read blinked'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow('the read blinked')
      expect(reconcileFinance).toHaveBeenCalledTimes(2)
      expect(reconcileFiscal).toHaveBeenCalledTimes(2)
    })

    it('hands the organization to the check of the paid orders with no entry, and a failure of it does not hide the others', async () => {
      reconcilePaidOrders.mockClear()
      reconcileFiscal.mockClear()
      await reconcile({ organizationId: ORG_ID })
      expect(reconcilePaidOrders).toHaveBeenCalledWith(ORG_ID)
      reconcilePaidOrders.mockRejectedValueOnce(new Error('the paid orders blinked'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow('the paid orders blinked')
      expect(reconcileFiscal).toHaveBeenCalledTimes(2)
    })

    it('checks the fiscal documents even when the books failed, and rejects the job so the queue asks again', async () => {
      reconcileFiscal.mockClear()
      reconcileFinance.mockRejectedValueOnce(new Error('the database blinked'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow('the database blinked')
      expect(reconcileFiscal).toHaveBeenCalledWith(ORG_ID)
    })

    it('checks the books even when the fiscal documents failed, and rejects the job', async () => {
      reconcileFinance.mockClear()
      reconcileFiscal.mockRejectedValueOnce(new Error('the queue blinked'))
      await expect(reconcile({ organizationId: ORG_ID })).rejects.toThrow('the queue blinked')
      expect(reconcileFinance).toHaveBeenCalledWith(ORG_ID)
    })

    it('keeps both causes when the books and the fiscal documents both failed', async () => {
      reconcileFinance.mockRejectedValueOnce(new Error('the database blinked'))
      reconcileFiscal.mockRejectedValueOnce(new Error('the queue blinked'))
      const error = await reconcile({ organizationId: ORG_ID }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors.map((cause: Error) => cause.message)).toEqual([
        'the database blinked',
        'the queue blinked'
      ])
    })

    it('does not check the fiscal documents of an organization the schema refused', async () => {
      reconcileFiscal.mockClear()
      await expect(reconcile({ organizationId: 'mine' })).rejects.toBeInstanceOf(UnrecoverableError)
      expect(reconcileFiscal).not.toHaveBeenCalled()
    })

    it.each([
      ['an organization that is not an id', { organizationId: 'mine' }],
      ['no organization', {}],
      ['a store instead of an organization', { storeId: ORG_ID }]
    ])('refuses %s, and does not ask again', async (_label, data) => {
      reconcileFinance.mockClear()
      await expect(reconcile(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(reconcileFinance).not.toHaveBeenCalled()
    })
  })

  describe('verify-ledger-chain jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const verify = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.VERIFY_LEDGER_CHAIN,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('hands the organization to the check of the chain, nothing else', async () => {
      checkChain.mockClear()
      await verify({ organizationId: ORG_ID })
      expect(checkChain).toHaveBeenCalledWith(ORG_ID, expect.any(Date), undefined)
    })

    it('hands who asked for the check along, when a person did', async () => {
      const asker = '1b8f2f1e-6a38-4a4c-9b3e-0d6d3f0f6c11'
      checkChain.mockClear()
      await verify({ organizationId: ORG_ID, requestedBy: asker })
      expect(checkChain).toHaveBeenCalledWith(ORG_ID, expect.any(Date), asker)
    })

    it.each([
      ['an organization that is not an id', { organizationId: 'mine' }],
      ['no organization', {}],
      ['a store instead of an organization', { storeId: ORG_ID }]
    ])('refuses %s, and does not ask again', async (_label, data) => {
      checkChain.mockClear()
      await expect(verify(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(checkChain).not.toHaveBeenCalled()
    })
  })

  describe('the replay of carrier events', () => {
    const data = {
      storeId: '8d88e80f-cecb-408a-bd99-9da2db20a7da',
      connectionId: '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0',
      providerCode: '16:115'
    }
    const replay = (payload: unknown): Promise<void> =>
      processor.process({
        name: JobNames.REPROCESS_CARRIER_EVENTS,
        data: JSON.parse(JSON.stringify(payload)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('hands the code of the connection to the replay, and keeps nothing else the job carries', async () => {
      await replay({ ...data, extra: 'dropped', correlationId: 'c' })

      expect(reprocess).toHaveBeenCalledWith({ ...data, correlationId: 'c' })
    })

    it.each([
      ['failed', { ...clean, failed: 1 }],
      ['unconfirmed', { ...clean, unconfirmed: 2 }]
    ])('asks again when lines %s, so they are not kept for good', async (_name, report) => {
      reprocess.mockResolvedValueOnce(report)

      const attempt = replay(data)

      await expect(attempt).rejects.toThrow('could not be replayed yet')
      await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError)
    })

    it.each([
      ['a store that is not an id', { ...data, storeId: 'all' }],
      ['a connection that is not an id', { ...data, connectionId: 'x' }],
      ['no code', { storeId: data.storeId, connectionId: data.connectionId }],
      ['an empty code', { ...data, providerCode: '' }],
      ['a code too long to be one', { ...data, providerCode: 'x'.repeat(500) }]
    ])('refuses for good a job with %s', async (_name, payload) => {
      await expect(replay(payload)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(reprocess).not.toHaveBeenCalled()
    })
  })

  describe('the reconciliation of the stock', () => {
    const STORE_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const reconcile = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.RECONCILE_INVENTORY,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('reconciles the store the job names, and fetches nothing', async () => {
      await reconcile({ storeId: STORE_ID, correlationId: 'c' })

      expect(reconcileStore).toHaveBeenCalledWith(STORE_ID)
      expect(fetch).not.toHaveBeenCalled()
    })

    it.each([
      ['no store', {}],
      ['a store that is not an id', { storeId: 'all' }],
      ['a store that is not text', { storeId: 7 }]
    ])('refuses for good a job with %s, and reconciles nothing', async (_name, data) => {
      await expect(reconcile(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(reconcileStore).not.toHaveBeenCalled()
    })
  })
  describe('the nightly retention of a store (TDD_05 §10.4)', () => {
    const STORE_ID = '3c9d1e5a-7b2f-4d86-a0c4-5e6f70819203'
    const retention = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.ENFORCE_RETENTION,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('runs the retention of the store the job names, and nothing else', async () => {
      await retention({ storeId: STORE_ID, correlationId: 'c' })

      expect(enforceRetention).toHaveBeenCalledWith(STORE_ID)
      expect(reconcileStore).not.toHaveBeenCalled()
    })

    it.each([
      ['no store', {}],
      ['a store that is not an id', { storeId: 'all' }],
      ['a store that is not text', { storeId: 7 }]
    ])('refuses for good a job with %s, and deletes nothing', async (_name, data) => {
      await expect(retention(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(enforceRetention).not.toHaveBeenCalled()
    })

    it('lets a failed run reject, so the queue tries the store again', async () => {
      enforceRetention.mockRejectedValueOnce(new Error('a category failed'))

      await expect(retention({ storeId: STORE_ID })).rejects.toThrow('a category failed')
    })
  })
  describe('the clearing of the data of an erased customer (Step 7.2-C)', () => {
    const STORE_ID = '3c9d1e5a-7b2f-4d86-a0c4-5e6f70819203'
    const CUSTOMER_ID = '5e1f3a77-9d4b-4f08-b2e6-7a8b9c0d1e2f'
    const clear = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.ERASE_CUSTOMER_DATA,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    it('clears the customer the job names in the store it names, and nothing else', async () => {
      await clear({ storeId: STORE_ID, customerId: CUSTOMER_ID })

      expect(clearErased).toHaveBeenCalledWith(STORE_ID, CUSTOMER_ID)
      expect(enforceRetention).not.toHaveBeenCalled()
    })

    it.each([
      ['no customer', { storeId: STORE_ID }],
      ['a customer that is not an id', { storeId: STORE_ID, customerId: 'all' }],
      ['no store', { customerId: CUSTOMER_ID }]
    ])('refuses for good a job with %s, and clears nothing', async (_name, data) => {
      await expect(clear(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(clearErased).not.toHaveBeenCalled()
    })

    it('completes without a retry when the customer is gone or was not erased', async () => {
      clearErased.mockResolvedValueOnce({ cleared: false, skipped: true })

      await expect(clear({ storeId: STORE_ID, customerId: CUSTOMER_ID })).resolves.toBeUndefined()
    })

    it('rejects while something is left, so the queue asks again', async () => {
      clearErased.mockResolvedValueOnce({ cleared: false, skipped: false })

      await expect(clear({ storeId: STORE_ID, customerId: CUSTOMER_ID })).rejects.toThrow(
        'not all cleared'
      )
    })
  })
  describe('the intake of a public data request (Step 7.2-H1a)', () => {
    const intake = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.DSR_INTAKE,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('hands the sealed payload to the intake and nothing else', async () => {
      await intake({ sealed: 'c2VhbGVk' })

      expect(handleDsrIntake).toHaveBeenCalledWith('c2VhbGVk')
      expect(clearErased).not.toHaveBeenCalled()
    })

    it.each([
      ['no payload', {}],
      ['an empty payload', { sealed: '' }]
    ])('refuses for good a job with %s', async (_name, data) => {
      await expect(intake(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(handleDsrIntake).not.toHaveBeenCalled()
    })

    it('hands on only the payload: whatever else the job carries is never read', async () => {
      await intake({ sealed: 'c2VhbGVk', email: 'ana@example.com' })

      expect(handleDsrIntake).toHaveBeenCalledWith('c2VhbGVk')
    })

    it('fails the job when the intake fails, so the queue asks again', async () => {
      handleDsrIntake.mockRejectedValueOnce(new Error('redis down'))

      await expect(intake({ sealed: 'c2VhbGVk' })).rejects.toThrow('redis down')
    })
  })
  describe('the poll of a carrier (TDD_17 §4.9)', () => {
    const STORE_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const CONNECTION_ID = '5b0e7c7a-2f3b-4a53-8f0e-6f5d2c1b9a10'
    const pollJob = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.POLL_SHIPMENT_STATUS,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 3 }
      } as unknown as ProcessorJob)

    it('asks the connection the job names, and asks for the old packages only when it says so', async () => {
      await pollJob({ storeId: STORE_ID, connectionId: CONNECTION_ID, includeOld: true })

      expect(poll).toHaveBeenCalledWith(STORE_ID, CONNECTION_ID, { includeOld: true })
      expect(fetch).not.toHaveBeenCalled()
    })

    it.each([
      ['no connection', { storeId: STORE_ID, includeOld: false }],
      ['a connection that is no id', { storeId: STORE_ID, connectionId: 'x', includeOld: false }],
      ['no store', { connectionId: CONNECTION_ID, includeOld: false }],
      ['no word on the old packages', { storeId: STORE_ID, connectionId: CONNECTION_ID }]
    ])('refuses for good a job with %s, and polls nothing', async (_name, data) => {
      await expect(pollJob(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(poll).not.toHaveBeenCalled()
    })
  })

  describe('the bulk run of labels (TDD_17 §4.6)', () => {
    const STORE_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const JOB_ID = '5b0e7c7a-2f3b-4a53-8f0e-6f5d2c1b9a10'
    const bulkJob = (data: unknown, attemptsMade = 0): Promise<void> =>
      processor.process({
        name: JobNames.BULK_LABELS_MERGE,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade,
        opts: { attempts: 2 }
      } as unknown as ProcessorJob)

    it('hands the run to the runner with what the request chose, and keeps nothing else', async () => {
      const pickup = { date: '2026-12-01', from: '09:00', to: '12:00' }
      await bulkJob({
        storeId: STORE_ID,
        jobId: JOB_ID,
        connectionId: '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0',
        locationIds: { departmentId: '2', municipalityId: '21' },
        locationsByConnection: {
          '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0': { departmentId: '2', municipalityId: '21' }
        },
        pickup,
        canOverridePrice: true,
        extra: 'dropped'
      })

      expect(runBulk).toHaveBeenCalledWith(
        {
          storeId: STORE_ID,
          jobId: JOB_ID,
          connectionId: '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0',
          locationIds: { departmentId: '2', municipalityId: '21' },
          locationsByConnection: {
            '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0': { departmentId: '2', municipalityId: '21' }
          },
          pickup,
          canOverridePrice: true
        },
        false
      )
      expect(fetch).not.toHaveBeenCalled()
    })

    it('tells the runner when this is the last attempt, so that it closes the run as failed', async () => {
      await bulkJob({ storeId: STORE_ID, jobId: JOB_ID, canOverridePrice: false }, 1)

      expect(runBulk).toHaveBeenCalledWith(
        { storeId: STORE_ID, jobId: JOB_ID, canOverridePrice: false },
        true
      )
    })

    it.each([
      ['no run', { storeId: STORE_ID, canOverridePrice: false }],
      ['a run that is no id', { storeId: STORE_ID, jobId: 'x', canOverridePrice: false }],
      ['no store', { jobId: JOB_ID, canOverridePrice: false }],
      ['no word on the price', { storeId: STORE_ID, jobId: JOB_ID }],
      [
        'a pickup that ends before it starts',
        {
          storeId: STORE_ID,
          jobId: JOB_ID,
          canOverridePrice: false,
          pickup: { date: '2026-12-01', from: '12:00', to: '09:00' }
        }
      ],
      [
        'a place without its municipality',
        {
          storeId: STORE_ID,
          jobId: JOB_ID,
          canOverridePrice: false,
          locationIds: { departmentId: '2' }
        }
      ]
    ])('refuses for good a job with %s, and runs nothing', async (_name, data) => {
      await expect(bulkJob(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(runBulk).not.toHaveBeenCalled()
    })
  })

  describe('the void of a guide (TDD_17 §4.8)', () => {
    const STORE_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const SHIPMENT_ID = '5b0e7c7a-2f3b-4a53-8f0e-6f5d2c1b9a10'
    const USER_ID = '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0'
    const voidJob = (data: unknown, attemptsMade = 0): Promise<void> =>
      processor.process({
        name: JobNames.CANCEL_SHIPMENT,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    it('hands the guide to the canceller with who asked, and keeps nothing else', async () => {
      await voidJob({
        storeId: STORE_ID,
        shipmentId: SHIPMENT_ID,
        requestedBy: USER_ID,
        extra: 'dropped'
      })

      expect(runVoid).toHaveBeenCalledWith(
        { storeId: STORE_ID, shipmentId: SHIPMENT_ID, requestedBy: USER_ID },
        false
      )
    })

    it('tells the canceller when this is the last of the five attempts, and takes the system as who asked', async () => {
      await voidJob({ storeId: STORE_ID, shipmentId: SHIPMENT_ID, requestedBy: null }, 4)

      expect(runVoid).toHaveBeenCalledWith(
        { storeId: STORE_ID, shipmentId: SHIPMENT_ID, requestedBy: null },
        true
      )
    })

    it('lets the queue ask again when the canceller says the carrier did not answer', async () => {
      runVoid.mockRejectedValueOnce(new Error('asking again'))

      await expect(
        voidJob({ storeId: STORE_ID, shipmentId: SHIPMENT_ID, requestedBy: null })
      ).rejects.not.toBeInstanceOf(UnrecoverableError)
    })

    it.each([
      ['no shipment', { storeId: STORE_ID, requestedBy: null }],
      ['a shipment that is no id', { storeId: STORE_ID, shipmentId: 'x', requestedBy: null }],
      ['no store', { shipmentId: SHIPMENT_ID, requestedBy: null }],
      ['no word on who asked', { storeId: STORE_ID, shipmentId: SHIPMENT_ID }]
    ])('refuses for good a job with %s, and voids nothing', async (_name, data) => {
      await expect(voidJob(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(runVoid).not.toHaveBeenCalled()
    })
  })
  describe('the sync of a pickup', () => {
    const STORE_ID = '0b1f5a63-8d2e-4c4d-9a41-0a1b2c3d4e5f'
    const PICKUP_ID = '7c0e7c7a-2f3b-4a53-8f0e-6f5d2c1b9a11'
    const USER_ID = '0a4bb3b1-3b6c-4a4f-8b53-6dd1b5a5c2f0'
    const pickupJob = (data: unknown, attemptsMade = 0): Promise<void> =>
      processor.process({
        name: JobNames.SYNC_PICKUP,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    it('hands the pickup over with who asked, and keeps nothing else', async () => {
      await pickupJob({ storeId: STORE_ID, pickupId: PICKUP_ID, requestedBy: USER_ID, extra: 'x' })

      expect(runPickup).toHaveBeenCalledWith(
        { storeId: STORE_ID, pickupId: PICKUP_ID, requestedBy: USER_ID },
        false
      )
    })

    it('tells the syncer when this is the last of the five attempts', async () => {
      await pickupJob({ storeId: STORE_ID, pickupId: PICKUP_ID, requestedBy: null }, 4)

      expect(runPickup).toHaveBeenCalledWith(
        { storeId: STORE_ID, pickupId: PICKUP_ID, requestedBy: null },
        true
      )
    })

    it('lets the queue ask again when the carrier did not answer', async () => {
      runPickup.mockRejectedValueOnce(new Error('asking again'))

      await expect(
        pickupJob({ storeId: STORE_ID, pickupId: PICKUP_ID, requestedBy: null })
      ).rejects.not.toBeInstanceOf(UnrecoverableError)
    })

    it.each([
      ['no pickup', { storeId: STORE_ID, requestedBy: null }],
      ['a pickup that is no id', { storeId: STORE_ID, pickupId: 'x', requestedBy: null }],
      ['no store', { pickupId: PICKUP_ID, requestedBy: null }],
      ['no word on who asked', { storeId: STORE_ID, pickupId: PICKUP_ID }]
    ])('refuses for good a job with %s, and asks nothing', async (_name, data) => {
      await expect(pickupJob(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(runPickup).not.toHaveBeenCalled()
    })
  })

  describe('the evaluation of the pickups', () => {
    const evaluateJob = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.EVALUATE_PICKUPS,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 1 }
      } as unknown as ProcessorJob)

    it('hands the minute to the evaluator and keeps nothing else the job carries', async () => {
      await evaluateJob({ minute: 29_000_000, extra: 'dropped' })

      expect(evaluatePickups).toHaveBeenCalledWith({ minute: 29_000_000 })
    })

    it.each([
      ['no minute', {}],
      ['a minute that is not a number', { minute: 'now' }],
      ['a minute that is not whole', { minute: 1.5 }]
    ])('refuses for good a job with %s, and evaluates nothing', async (_name, data) => {
      await expect(evaluateJob(data)).rejects.toBeInstanceOf(UnrecoverableError)
      expect(evaluatePickups).not.toHaveBeenCalled()
    })
  })

  describe('report-fiscal-contingency jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const CONTINGENCY_ID = '9e99f91f-dfdc-419b-ae00-aeb3ee1f31eb'
    const report = (data: unknown, attemptsMade = 0): Promise<void> =>
      processor.process({
        name: JobNames.REPORT_FISCAL_CONTINGENCY,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade,
        opts: { attempts: 6 }
      } as unknown as ProcessorJob)

    it('hands the organization and the contingency to the service, nothing else', async () => {
      reportContingency.mockClear()
      await report({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID, correlationId: 'c' })
      expect(reportContingency).toHaveBeenCalledWith(ORG_ID, CONTINGENCY_ID)
    })

    it('lets the error of an authority that did not answer reach the queue, and tells a person only on the last attempt', async () => {
      reportContingencyExhausted.mockClear()
      reportContingency.mockRejectedValue(new Error('the fiscal provider did not answer'))
      await expect(
        report({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID }, 0)
      ).rejects.not.toBeInstanceOf(UnrecoverableError)
      expect(reportContingencyExhausted).not.toHaveBeenCalled()
      await expect(
        report({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID }, 5)
      ).rejects.toThrow(/did not answer/)
      expect(reportContingencyExhausted).toHaveBeenCalledWith(ORG_ID, CONTINGENCY_ID)
      reportContingency.mockResolvedValue('reported')
    })

    it.each([
      ['a contingency that is not an id', { contingencyId: 'all' }],
      ['an organization that is not an id', { organizationId: 'mine' }]
    ])('refuses %s, and does not ask again', async (_label, patch) => {
      reportContingency.mockClear()
      await expect(
        report({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID, ...patch })
      ).rejects.toBeInstanceOf(UnrecoverableError)
      expect(reportContingency).not.toHaveBeenCalled()
    })
  })

  describe('process-fiscal-batch jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const BATCH_ID = '1a11a11a-1111-4111-8111-111111111111'
    const step = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.PROCESS_FISCAL_BATCH,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 1 }
      } as unknown as ProcessorJob)

    it('hands the organization and the lot to the service, nothing else', async () => {
      processBatch.mockClear()
      await step({ organizationId: ORG_ID, batchId: BATCH_ID, correlationId: 'c' })
      expect(processBatch).toHaveBeenCalledWith(ORG_ID, BATCH_ID)
    })

    it('lets the failure of a step reach the queue, so that it is tried again', async () => {
      processBatch.mockRejectedValueOnce(new Error('the fiscal provider did not answer'))
      await expect(
        step({ organizationId: ORG_ID, batchId: BATCH_ID, correlationId: 'c' })
      ).rejects.toThrow(/did not answer/)
    })

    it.each([
      ['a lot that is not an id', { batchId: 'all' }],
      ['an organization that is not an id', { organizationId: 'mine' }]
    ])('refuses %s, and sends nothing', async (_label, patch) => {
      processBatch.mockClear()
      await expect(
        step({ organizationId: ORG_ID, batchId: BATCH_ID, ...patch })
      ).rejects.toBeInstanceOf(UnrecoverableError)
      expect(processBatch).not.toHaveBeenCalled()
    })
  })

  describe('probe-fiscal-contingency jobs', () => {
    const ORG_ID = '8d88e80f-cecb-408a-bd99-9da2db20a7da'
    const CONTINGENCY_ID = '9e99f91f-dfdc-419b-ae00-aeb3ee1f31eb'
    const probe = (data: unknown): Promise<void> =>
      processor.process({
        name: JobNames.PROBE_FISCAL_CONTINGENCY,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 1 }
      } as unknown as ProcessorJob)

    it('hands the organization and the contingency to the service, nothing else', async () => {
      probeContingency.mockClear()
      await probe({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID, correlationId: 'c' })
      expect(probeContingency).toHaveBeenCalledWith(ORG_ID, CONTINGENCY_ID)
    })

    it.each([
      ['a contingency that is not an id', { contingencyId: 'all' }],
      ['an organization that is not an id', { organizationId: 'mine' }]
    ])('refuses %s, and does not probe', async (_label, patch) => {
      probeContingency.mockClear()
      await expect(
        probe({ organizationId: ORG_ID, contingencyId: CONTINGENCY_ID, ...patch })
      ).rejects.toBeInstanceOf(UnrecoverableError)
      expect(probeContingency).not.toHaveBeenCalled()
    })
  })

  describe('the files', () => {
    const mediaId = '5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f607182'
    const storeId = '0b1f5a63-8d2e-4c4d-9a41-0a1b2c3d4e5f'
    const userId = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f70819203'
    const runMedia = (name: string, data: unknown): Promise<void> =>
      processor.process({
        name,
        data: JSON.parse(JSON.stringify(data)) as unknown,
        attemptsMade: 0,
        opts: { attempts: 5 }
      } as unknown as ProcessorJob)

    beforeEach(() => {
      scan.mockClear()
      processImage.mockClear()
    })

    it('hands the pipeline the store of the job as the owner of the work', async () => {
      await runMedia(JobNames.SCAN_FILE, { mediaId, storeId })
      expect(scan).toHaveBeenCalledWith(mediaId, { storeId }, false)
      await runMedia(JobNames.PROCESS_IMAGE, { mediaId, storeId })
      expect(processImage).toHaveBeenCalledWith(mediaId, { storeId })
    })

    it('hands it the person for an avatar, which has no store', async () => {
      await runMedia(JobNames.SCAN_FILE, { mediaId, userId })
      expect(scan).toHaveBeenCalledWith(mediaId, { userId }, false)
    })

    it('fails, for good, a job that names neither a store nor a person, or both', async () => {
      for (const data of [{ mediaId }, { mediaId, storeId, userId }]) {
        await expect(runMedia(JobNames.SCAN_FILE, data)).rejects.toBeInstanceOf(UnrecoverableError)
      }
      expect(scan).not.toHaveBeenCalled()
    })
  })
})
