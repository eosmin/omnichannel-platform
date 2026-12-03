import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction, type AuditActionType } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  ComplianceConfig,
  ErasedDataCategory,
  type ErasedDataCategoryName,
  RetentionRun
} from '@platform/core/compliance'
import { JobContext, PrismaService } from '@platform/core/database'
import { MessageMetadataKeys, MessageType } from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import { NotificationParamKeys, NotificationResourceTypes } from '@platform/core/notifications'
import { MediaPurpose, objectKeysOf } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { inBatches } from './retention-batches'

// rls-context: every access runs inside JobContext.forStore of the store of the customer (the raw updates are the steps `inStore` runs)

// What one run did, in counts: never a value of the person
export interface ErasedDataReport {
  messages: number
  revisions: number
  csatComments: number
  notifications: number
  files: number
  // Files whose objects the bucket would not delete: their rows stay, so the next run asks again
  filesLeft: number
  // True when every category was done and the customer was marked as cleared
  cleared: boolean
  // True when a category stopped with rows left and nothing failed: the batch cap of a run, or the time budget of the sweep. The next run
  // takes the rest, which is no failure
  unfinished: boolean
  // True when there was nothing to do and nothing was touched: the customer is gone or was not erased (a job for it has no reason to retry)
  skipped: boolean
}

// The batches a run may take for each category: the cap of a job, or no cap when the run has a time budget (the time is the cap)
function batchCap(until: number): number {
  return Number.isFinite(until) ? Number.POSITIVE_INFINITY : RetentionRun.MAX_BATCHES
}

// What hangs from an erased customer (TDD_05 §10.3, Step 7.2-C), cleared in the context of its store: the text of its messages (the
// placeholder, the rows stay for the metrics), the text of their past edits, the free text of its conversations (the survey, the notes of a snooze), the name that its
// notifications carry, and the files of its messages (the objects and the rows). The documents of an order are the books' and stay, as does
// every system line (they hold no word of the person). Idempotent and resumable: each category selects only what is not cleared yet, so a run
// that died, or a bucket that failed halfway, is finished by the next one (the job's retries, then the daily sweep), and the customer is marked
// as cleared only when nothing is left. It refuses a customer who is not erased: this is the one code that deletes the text of a live person.
@Injectable()
export class ErasedCustomerData {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(ErasedCustomerData.name)
  }

  // `until`: the moment (epoch ms) after which no other batch starts (the time budget of the daily sweep). With it a customer is not cut at the
  // batch cap of a job (a thread of more than 20 000 messages is finished in one night, as far as the time allows) and a very large thread
  // never outlasts the lock of the run: what is left is found by the next one. Without it (the job of the erasure) the cap holds and the queue retries
  async clear(
    storeId: string,
    customerId: string,
    until: number = Number.POSITIVE_INFINITY
  ): Promise<ErasedDataReport> {
    const report: ErasedDataReport = {
      messages: 0,
      revisions: 0,
      csatComments: 0,
      notifications: 0,
      files: 0,
      filesLeft: 0,
      cleared: false,
      unfinished: false,
      skipped: false
    }
    const customer = await this.keptIfItFails(storeId, customerId, () =>
      this.jobContext.forStore(storeId, () =>
        this.prisma.client.customer.findFirst({
          where: { id: customerId, storeId },
          select: { erasedAt: true, erasedDataPurgedAt: true }
        })
      )
    )
    // Gone, or a customer that was not erased: nothing to clear (and nothing that this may touch)
    if (customer === null || customer.erasedAt === null) {
      report.skipped = true
      return report
    }
    // Already marked as cleared: it runs again all the same (the second run, the sweep of the days after), and finds nothing unless a write was in
    // flight at the erasure. It marks and audits only the first time
    const firstTime = customer.erasedDataPurgedAt === null
    // The sweep takes the customers tried longest ago first: one that keeps failing does not starve the others
    await this.keptIfItFails(storeId, customerId, () =>
      this.jobContext.forStore(storeId, () =>
        this.prisma.client.customer.updateMany({
          where: { id: customerId, storeId, erasedAt: { not: null } },
          data: { erasedDataAttemptedAt: new Date() }
        })
      )
    )

    let more = false
    // Each category runs apart: one that fails does not keep the others (the files above all) from running; the first failure is thrown at the end
    const failures: unknown[] = []
    const attempt = async (
      work: () => Promise<{ deleted: number; more: boolean }>
    ): Promise<number> => {
      try {
        const outcome = await work()
        more = more || outcome.more
        return outcome.deleted
      } catch (error) {
        failures.push(error)
        this.logger.warn(
          { storeId, customerId, errorName: errorName(error) },
          'a category of the clearing of an erased customer failed'
        )
        return 0
      }
    }
    report.messages = await attempt(() =>
      this.inStore(storeId, customerId, ErasedDataCategory.MESSAGES, until, limit =>
        this.messages(storeId, customerId, limit)
      )
    )
    report.revisions = await attempt(() =>
      this.inStore(storeId, customerId, ErasedDataCategory.REVISIONS, until, limit =>
        this.revisions(storeId, customerId, limit)
      )
    )
    report.csatComments = await attempt(() =>
      this.inStore(storeId, customerId, ErasedDataCategory.CONVERSATION_NOTES, until, limit =>
        this.conversationNotes(storeId, customerId, limit)
      )
    )
    report.notifications = await attempt(() =>
      this.inStore(storeId, customerId, ErasedDataCategory.NOTIFICATIONS, until, limit =>
        this.notifications(storeId, customerId, limit)
      )
    )
    let filesLeft = 0
    await attempt(async () => {
      const outcome = await this.files(storeId, customerId, until)
      report.files = outcome.deleted
      filesLeft = outcome.left
      return { deleted: outcome.deleted, more: outcome.more }
    })
    report.filesLeft = filesLeft
    // A marked customer whose later writes were not all cleared stays in reach of the sweep, which only takes recent marks
    if (!firstTime && (failures.length > 0 || more || filesLeft > 0)) {
      await this.keepInRecheck(storeId, customerId)
    }
    if (failures.length > 0) {
      this.logger.info(
        { storeId, customerId, ...report },
        'the data of an erased customer was cleared in part'
      )
      throw failures[0]
    }

    // Marked only when nothing waits: the sweep takes the customers that are not
    // Rows are left, and no bucket failed: the cap or the time budget stopped the run, which is not a failure
    report.unfinished = more && report.filesLeft === 0
    if (!more && report.filesLeft === 0) {
      report.cleared = true
      if (firstTime) await this.markCleared(storeId, customerId, report)
    }
    this.logger.info(
      { storeId, customerId, ...report },
      'the data of an erased customer was cleared'
    )
    return report
  }

  // A run that fails before its categories has cleared nothing of what a later write left: the customer stays in reach as well
  private async keptIfItFails<T>(
    storeId: string,
    customerId: string,
    step: () => Promise<T>
  ): Promise<T> {
    try {
      return await step()
    } catch (error) {
      await this.keepInRecheck(storeId, customerId)
      throw error
    }
  }

  // Moves the mark to now, so the sweep takes the customer again; nothing is recorded, as nothing is cleared by it. A failure is only
  // logged: it must not hide the failure of the run
  private async keepInRecheck(storeId: string, customerId: string): Promise<void> {
    try {
      await this.jobContext.forStore(storeId, () =>
        this.prisma.client.customer.updateMany({
          where: { id: customerId, storeId, erasedDataPurgedAt: { not: null } },
          data: { erasedDataPurgedAt: new Date() }
        })
      )
    } catch (error) {
      this.logger.error(
        { storeId, customerId, errorName: errorName(error) },
        'an erased customer with data left could not be kept for the next sweep'
      )
    }
  }

  // The end of the erasure, with counts only: when the data was gone is what the entry of the request cannot say. The mark and its entry
  // are one unit: a marked customer is never recorded again, so a mark without its entry would lose it for good. Only the run that marks
  // records (two runs of one customer can meet). The counts are the ones of this run; what earlier runs cleared is in their batch entries
  private markCleared(storeId: string, customerId: string, report: ErasedDataReport) {
    return this.jobContext.forStore(storeId, async () => {
      const marked = await this.prisma.client.customer.updateMany({
        where: { id: customerId, storeId, erasedAt: { not: null }, erasedDataPurgedAt: null },
        data: { erasedDataPurgedAt: new Date() }
      })
      if (marked.count !== 1) return
      await this.record(AuditAction.CUSTOMER_ERASED_DATA_CLEARED, storeId, customerId, {
        messages: report.messages,
        revisions: report.revisions,
        conversationNotes: report.csatComments,
        notifications: report.notifications,
        files: report.files
      })
    })
  }

  // Throws when it cannot be written, which rolls back the unit it is called in
  private record(
    action: AuditActionType,
    storeId: string,
    customerId: string,
    metadata: Record<string, unknown>
  ): Promise<void> {
    return this.audit.logInTransaction({
      action,
      actor: { system: true },
      storeId,
      resourceType: 'customer',
      resourceId: customerId,
      metadata
    })
  }

  // One category in batches. `step` clears one batch and says how many it took; a batch that comes back short ends the category. Each
  // batch and its entry are one unit: what is cleared is recorded then, whether or not the run ever gets to mark the customer
  private inStore(
    storeId: string,
    customerId: string,
    category: ErasedDataCategoryName,
    until: number,
    step: (limit: number) => Promise<number>
  ) {
    return inBatches(
      RetentionRun.BATCH_SIZE,
      batchCap(until),
      async () => {
        const taken = await this.jobContext.forStore(storeId, async () => {
          const count = await step(RetentionRun.BATCH_SIZE)
          if (count > 0) {
            await this.record(AuditAction.CUSTOMER_ERASED_DATA_BATCH_CLEARED, storeId, customerId, {
              category,
              count
            })
          }
          return count
        })
        return { taken, deleted: taken }
      },
      () => Date.now() > until
    )
  }

  // The text of the messages of the conversations of the customer: free text, the text waiting for an edit and the metadata (a template keeps
  // the variables it was filled with, a reply keeps what it quotes). A system line, a product card and the summary of an order are not touched (they hold the books' data, not words of the person; what an order copied is the debt (b) of the plan); a message of an order keeps only its pointer in the metadata (its text and the variables of its template are cleared). Only a row that still holds something
  private messages(storeId: string, customerId: string, limit: number): Promise<number> {
    const placeholder = ComplianceConfig.ERASED_CONTENT_PLACEHOLDER
    const pointer = MessageMetadataKeys.ORDER_MESSAGE
    return this.prisma.client.$executeRaw`
      UPDATE messages SET
        content = CASE WHEN content IS NULL THEN NULL ELSE ${placeholder} END,
        pending_content = NULL,
        -- A message of an order keeps only its pointer (the thread draws its line from it); the variables of its template are the person's
        metadata = CASE WHEN jsonb_exists(COALESCE(metadata, '{}'::jsonb), ${pointer}::text)
          THEN jsonb_build_object(${pointer}::text, metadata -> ${pointer}::text) ELSE NULL END
      WHERE id IN (
        SELECT m.id FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE m.store_id = ${storeId} AND c.store_id = ${storeId} AND c.customer_id = ${customerId}
          AND m.type NOT IN (${MessageType.SYSTEM}, ${MessageType.ORDER_SUMMARY}, ${MessageType.PRODUCT_CARD})
          AND ((m.content IS NOT NULL AND m.content <> ${placeholder})
            OR m.pending_content IS NOT NULL
            OR (m.metadata IS NOT NULL AND m.metadata IS DISTINCT FROM
                CASE WHEN jsonb_exists(m.metadata, ${pointer}::text)
                  THEN jsonb_build_object(${pointer}::text, m.metadata -> ${pointer}::text) END))
        LIMIT ${limit})`
  }

  // The past versions of an edit are the text of the message too
  private revisions(storeId: string, customerId: string, limit: number): Promise<number> {
    return this.prisma.client.$executeRaw`
      DELETE FROM message_revisions WHERE id IN (
        SELECT r.id FROM message_revisions r
        JOIN messages m ON m.id = r.message_id
        JOIN conversations c ON c.id = m.conversation_id
        WHERE r.store_id = ${storeId} AND m.store_id = ${storeId} AND c.store_id = ${storeId}
          AND c.customer_id = ${customerId}
        LIMIT ${limit})`
  }

  // The free text that hangs from the conversation: what the customer wrote in a satisfaction survey (the score stays) and what an agent
  // wrote to snooze it or to mark it (`snooze_note`, `attention_note`: they often name the person or give a phone to call)
  private conversationNotes(storeId: string, customerId: string, limit: number): Promise<number> {
    return this.prisma.client.$executeRaw`
      UPDATE conversations SET csat_comment = NULL, snooze_note = NULL, attention_note = NULL WHERE id IN (
        SELECT id FROM conversations
        WHERE store_id = ${storeId} AND customer_id = ${customerId}
          AND (csat_comment IS NOT NULL OR snooze_note IS NOT NULL OR attention_note IS NOT NULL)
        LIMIT ${limit})`
  }

  // The name that a notification about the customer carries (`params.customer`), for whoever opens it or gets it by mail: the ones that point to a
  // conversation of the customer and the ones that point to a message of one (a mention in a note)
  private notifications(storeId: string, customerId: string, limit: number): Promise<number> {
    const placeholder = ComplianceConfig.ERASED_CONTENT_PLACEHOLDER
    const key = NotificationParamKeys.CUSTOMER
    return this.prisma.client.$executeRaw`
      UPDATE notifications SET params = jsonb_set(params, ARRAY[${key}]::text[], to_jsonb(${placeholder}::text)) WHERE id IN (
        SELECT n.id FROM notifications n
        WHERE n.store_id = ${storeId}
          AND jsonb_exists(n.params, ${key}) AND n.params ->> ${key} <> ${placeholder}
          AND ((n.resource_type = ${NotificationResourceTypes.CONVERSATION}
                AND n.resource_id IN (
                  SELECT c.id FROM conversations c WHERE c.store_id = ${storeId} AND c.customer_id = ${customerId}))
            OR (n.resource_type = ${NotificationResourceTypes.MESSAGE}
                AND n.resource_id IN (
                  SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
                  WHERE m.store_id = ${storeId} AND c.store_id = ${storeId} AND c.customer_id = ${customerId})))
        LIMIT ${limit})`
  }

  // The files of the messages of the customer. The objects go first and the row after, only when every object of it is gone: a bucket that
  // fails halfway leaves the row, and the next run finds it. The files that belong to an order are not here (they are its documents). Walked by
  // id, so a row that stays does not hide the ones after it.
  private async files(
    storeId: string,
    customerId: string,
    until: number
  ): Promise<{ deleted: number; left: number; more: boolean }> {
    let after = ''
    let deleted = 0
    let left = 0
    for (let batch = 0; batch < batchCap(until); batch += 1) {
      // The time budget of the sweep ends the walk between two batches: the next run starts again at the first row that is left
      if (Date.now() > until) return { deleted, left, more: true }
      const rows = await this.jobContext.forStore(storeId, () =>
        this.prisma.client.media.findMany({
          where: {
            storeId,
            purpose: MediaPurpose.MESSAGE,
            orderId: null,
            id: { gt: after },
            OR: [{ customerId }, { message: { conversation: { customerId, storeId } } }]
          },
          select: { id: true, key: true, variants: true },
          orderBy: { id: 'asc' },
          take: RetentionRun.BATCH_SIZE
        })
      )
      const removable: string[] = []
      const handled: typeof rows = []
      let stopped = false
      for (const file of rows) {
        // A batch of files is many calls to the bucket: the budget is asked between files too, so one batch never outlasts the lock
        if (Date.now() > until) {
          stopped = true
          break
        }
        handled.push(file)
        const { keys, foreign } = objectKeysOf(storeId, file)
        // A key outside the prefix of the store is not ours to delete: it stays in the bucket and said in the log
        if (foreign.length > 0) {
          this.logger.warn(
            { storeId, mediaId: file.id, count: foreign.length },
            'a file of an erased customer has a key outside the store: its row stays and the customer is not cleared'
          )
        }
        // A key that is not ours cannot be deleted: its row stays (and the customer is not marked as cleared) so the object does not lose its only trace
        let gone = foreign.length === 0
        for (const key of keys) {
          try {
            await this.storage.delete(key)
          } catch (error) {
            gone = false
            this.logger.warn(
              { storeId, mediaId: file.id, errorName: errorName(error) },
              'a file of an erased customer could not be removed from the bucket'
            )
          }
        }
        if (gone) removable.push(file.id)
        else left += 1
      }
      // A row that stays (a key that is not ours, a bucket that failed) is the trace of an object, not a place to keep the text of the person
      const kept = handled.filter(file => !removable.includes(file.id)).map(file => file.id)
      if (kept.length > 0 || removable.length > 0) {
        // The rows and their entry in one unit. The objects are already gone: a unit that is refused leaves the rows, and the next run
        // asks the bucket again (a missing object is no error) and records them then
        deleted += await this.jobContext.forStore(storeId, async () => {
          const redacted = await this.prisma.client.media.updateMany({
            where: {
              id: { in: kept },
              storeId,
              // Only what still holds something: a row that stays for good must not be recorded every night
              OR: [
                { filename: { not: ComplianceConfig.ERASED_CONTENT_PLACEHOLDER } },
                { caption: { not: null } }
              ]
            },
            data: { filename: ComplianceConfig.ERASED_CONTENT_PLACEHOLDER, caption: null }
          })
          const removed = await this.prisma.client.media.deleteMany({
            where: { id: { in: removable }, storeId }
          })
          if (removed.count > 0 || redacted.count > 0) {
            await this.record(AuditAction.CUSTOMER_ERASED_DATA_BATCH_CLEARED, storeId, customerId, {
              category: ErasedDataCategory.FILES,
              count: removed.count,
              redacted: redacted.count
            })
          }
          return removed.count
        })
      }
      if (stopped) return { deleted, left, more: true }
      after = rows.at(-1)?.id ?? after
      if (rows.length < RetentionRun.BATCH_SIZE) return { deleted, left, more: false }
    }
    return { deleted, left, more: true }
  }
}
