import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  AuditColdExport,
  auditColdExportLockKey,
  DataRetentionPolicies,
  orderDocumentCutoff,
  PlatformCleanup,
  RetentionCategory,
  type RetentionCategoryName,
  RetentionResourceTypes,
  RetentionRun
} from '@platform/core/compliance'
import { JobContext, PrismaService, WorkerLists } from '@platform/core/database'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import {
  ConversationStatus,
  FinanceSourceType,
  FiscalDocumentStatus,
  InvitationStatus,
  LegalBookKind,
  PluginInstallationStatus,
  PluginStatus
} from '@platform/core/domain'
import { ImageVariants, MediaPurpose, StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { AuditColdExporter } from '../../apps/worker/src/retention/audit-cold-exporter.service'
import { PlatformCleaner } from '../../apps/worker/src/retention/platform-cleaner.service'
import { StoreRetentionEnforcer } from '../../apps/worker/src/retention/store-retention-enforcer.service'
import { RetentionScheduler } from '../../apps/worker/src/schedulers/retention.scheduler'
import {
  createConversationOf,
  createCustomer,
  createInvitation,
  createMessage,
  createOrder,
  createWebhook,
  ensurePluginInstallation
} from '../builders'
import { createFinanceFixture, createPeriod, postTestEntry, simpleEntry } from '../builders/finance'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { unopenableSealed } from '../helpers/sealed-fixture'

const DAY_MS = 86_400_000
const daysAgo = (days: number, from: Date = new Date()): Date =>
  new Date(from.getTime() - days * DAY_MS)

const logger = {
  setContext: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
} as unknown as PinoLogger

// The retention of the worker (TDD_05 §9.3 and §10.4, Step 5.4 PR B) against the real database (as the role of the worker),
// the real bucket and the real rows of two stores of two organizations. The platform cleanup and the cold export of the
// audit log read the whole database, which the suites beside this one share: they run "in the past" (a clock and
// a date of 2001) so that they reach only the rows this suite made, which are older than anything the others write.
describe('The retention run of the worker', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let worker: PrismaService
  let storage: StorageService
  let enforcer: StoreRetentionEnforcer
  let cleaner: PlatformCleaner
  // The same cleaner with the sweep of the cookie banner turned on (off by default: the owner decides)
  let cookieCleaner: PlatformCleaner
  let exporter: AuditColdExporter
  const keys: string[] = []

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    worker = new PrismaService({ databaseUrl: connectionUrls().worker })
    storage = app.get(StorageService)
    enforcer = new StoreRetentionEnforcer(
      worker,
      storage,
      logger,
      new JobContext(worker),
      app.get(AuditService)
    )
    cleaner = new PlatformCleaner(
      worker,
      new JobContext(worker),
      logger,
      app.get(AuditService),
      false
    )
    cookieCleaner = new PlatformCleaner(
      worker,
      new JobContext(worker),
      logger,
      app.get(AuditService),
      true
    )
    exporter = new AuditColdExporter(worker, new WorkerLists(worker), storage, logger)
  })
  afterAll(async () => {
    for (const key of keys) await storage.delete(key).catch(() => undefined)
    await cleanUp(owner, prefix)
    await app.close()
    await owner.$disconnect()
  })

  async function putObject(key: string): Promise<string> {
    await storage.put(key, Buffer.from('x'), 'text/plain')
    keys.push(key)
    return key
  }

  // A conversation of the store with a message that carries a file (an original and a thumbnail in the bucket)
  async function conversationWithFile(
    storeId: string,
    input: { status: ConversationStatus; lastMessageAt: Date | null; createdAt?: Date }
  ) {
    const conversation = await createConversationOf(owner, {
      storeId,
      status: input.status,
      lastMessageAt: input.lastMessageAt
    })
    if (input.createdAt !== undefined) {
      await owner.conversation.update({
        where: { id: conversation.id },
        data: { createdAt: input.createdAt }
      })
    }
    const message = await createMessage(owner, { storeId, conversationId: conversation.id })
    const mediaId = randomUUID()
    const key = await putObject(StorageKeys.message(storeId, mediaId, 'a.txt'))
    const thumb = await putObject(StorageKeys.messageVariant(storeId, mediaId, ImageVariants.THUMB))
    await owner.media.create({
      data: {
        id: mediaId,
        storeId,
        purpose: MediaPurpose.MESSAGE,
        messageId: message.id,
        key,
        variants: { [ImageVariants.THUMB]: thumb },
        filename: 'a.txt',
        contentType: 'text/plain',
        fileSize: 1
      }
    })
    return { conversationId: conversation.id, messageId: message.id, mediaId, key, thumb }
  }

  describe('of a store (StoreRetentionEnforcer)', () => {
    beforeEach(async () => {
      await owner.retentionSettings.deleteMany({
        where: { storeId: { in: [ctx.storeA.id, ctx.storeB.id] } }
      })
    })

    it('deletes a resolved conversation past its window with its messages, its files and the objects of them', async () => {
      const old = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })

      const report = await enforcer.enforce(ctx.storeA.id)

      expect(report.conversations).toBeGreaterThanOrEqual(1)
      expect(await owner.conversation.count({ where: { id: old.conversationId } })).toBe(0)
      expect(await owner.message.count({ where: { id: old.messageId } })).toBe(0)
      expect(await owner.media.count({ where: { id: old.mediaId } })).toBe(0)
      expect(await storage.head(old.key)).toBeNull()
      expect(await storage.head(old.thumb)).toBeNull()
    })

    it('writes one system entry for the run, with the store and the counts, and none for a run that deleted nothing', async () => {
      const startedAt = new Date()
      const old = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      const where = {
        action: AuditAction.RETENTION_RUN,
        storeId: ctx.storeA.id,
        timestamp: { gte: startedAt }
      }

      const report = await enforcer.enforce(ctx.storeA.id)

      const entries = await waitForAuditEntries(owner, where)
      expect(entries).toHaveLength(1)
      const [entry] = entries
      expect(entry).toMatchObject({
        userId: null,
        organizationId: null,
        resourceType: RetentionResourceTypes.STORE,
        resourceId: ctx.storeA.id
      })
      expect(entry?.metadata).toEqual({
        counts: expect.objectContaining({ conversations: report.conversations }) as unknown,
        more: report.more,
        failed: []
      })
      // Counts only: nothing that names a row of the customer
      expect(JSON.stringify(entry?.metadata)).not.toContain(old.conversationId)
      expect(JSON.stringify(entry?.metadata)).not.toContain(old.messageId)
      // The other store has no entry from this run
      expect(
        await owner.auditLog.count({
          where: {
            action: AuditAction.RETENTION_RUN,
            storeId: ctx.storeB.id,
            timestamp: { gte: startedAt }
          }
        })
      ).toBe(0)

      // Nothing left to delete: the run leaves no entry
      const again = await enforcer.enforce(ctx.storeA.id)
      expect(again.conversations).toBe(0)
      // The writes of the audit are detached: wait for those in flight before saying that none was made
      await app.get(AuditService).onModuleDestroy()
      expect(await owner.auditLog.count({ where })).toBe(1)
    })

    // The summary or the label of an order, sent in the conversation as a message: the file belongs to the order (TDD_05 §10.4: an order is
    // never touched by the retention of a tenant), so it outlives the message it was sent with
    async function orderDocumentIn(storeId: string, conversationId: string, messageId: string) {
      const order = await createOrder(owner, { storeId })
      const mediaId = randomUUID()
      const key = await putObject(StorageKeys.message(storeId, mediaId, 'summary.pdf'))
      await owner.media.create({
        data: {
          id: mediaId,
          storeId,
          purpose: MediaPurpose.ORDER,
          orderId: order.id,
          messageId,
          key,
          filename: 'summary.pdf',
          contentType: 'application/pdf',
          fileSize: 1
        }
      })
      await owner.order.update({ where: { id: order.id }, data: { conversationId } })
      return { orderId: order.id, mediaId, key }
    }

    it('keeps the document of an order that was sent in a deleted conversation, and deletes the plain file beside it', async () => {
      const old = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      const document = await orderDocumentIn(ctx.storeA.id, old.conversationId, old.messageId)

      await enforcer.enforce(ctx.storeA.id)

      // The conversation, its message and the plain file are gone, with their objects
      expect(await owner.conversation.count({ where: { id: old.conversationId } })).toBe(0)
      expect(await owner.message.count({ where: { id: old.messageId } })).toBe(0)
      expect(await owner.media.count({ where: { id: old.mediaId } })).toBe(0)
      expect(await storage.head(old.key)).toBeNull()
      // The document of the order keeps its row and its object, and only loses the message it was sent with
      const kept = await owner.media.findUniqueOrThrow({ where: { id: document.mediaId } })
      expect(kept.orderId).toBe(document.orderId)
      expect(kept.messageId).toBeNull()
      expect(await storage.head(document.key)).not.toBeNull()
      const order = await owner.order.findUniqueOrThrow({ where: { id: document.orderId } })
      expect(order.conversationId).toBeNull()
    })

    it('keeps the document of an order of an archived conversation too, deletes its plain file, and touches no other store', async () => {
      const mine = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.ARCHIVED,
        lastMessageAt: daysAgo(900)
      })
      const mineDocument = await orderDocumentIn(ctx.storeA.id, mine.conversationId, mine.messageId)
      const theirs = await conversationWithFile(ctx.storeB.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(900)
      })
      const theirDocument = await orderDocumentIn(
        ctx.storeB.id,
        theirs.conversationId,
        theirs.messageId
      )

      await enforcer.enforce(ctx.storeA.id)

      // Store A: the conversation, its message and its plain file are gone; the document stays and the order forgets only the link
      expect(await owner.conversation.count({ where: { id: mine.conversationId } })).toBe(0)
      expect(await owner.message.count({ where: { id: mine.messageId } })).toBe(0)
      expect(await owner.media.count({ where: { id: mine.mediaId } })).toBe(0)
      expect(await storage.head(mine.key)).toBeNull()
      expect(await owner.media.count({ where: { id: mineDocument.mediaId } })).toBe(1)
      expect(await storage.head(mineDocument.key)).not.toBeNull()
      expect(
        (await owner.order.findUniqueOrThrow({ where: { id: mineDocument.orderId } }))
          .conversationId
      ).toBeNull()
      // Store B is not part of this run: its conversation, its file, its document and its order link stay as they were
      expect(await owner.conversation.count({ where: { id: theirs.conversationId } })).toBe(1)
      expect(await owner.media.count({ where: { id: theirs.mediaId } })).toBe(1)
      const theirKept = await owner.media.findUniqueOrThrow({
        where: { id: theirDocument.mediaId }
      })
      expect(theirKept.messageId).toBe(theirs.messageId)
      expect(await storage.head(theirDocument.key)).not.toBeNull()
      expect(
        (await owner.order.findUniqueOrThrow({ where: { id: theirDocument.orderId } }))
          .conversationId
      ).toBe(theirs.conversationId)
    })

    it('keeps the order made from a deleted conversation and removes only its link', async () => {
      const old = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      const order = await createOrder(owner, { storeId: ctx.storeA.id })
      await owner.order.update({
        where: { id: order.id },
        data: { conversationId: old.conversationId }
      })

      await enforcer.enforce(ctx.storeA.id)

      const kept = await owner.order.findUniqueOrThrow({ where: { id: order.id } })
      expect(kept.conversationId).toBeNull()
      expect(await owner.conversation.count({ where: { id: old.conversationId } })).toBe(0)
    })

    it('starts the window over for a conversation that was resolved or archived again after the cutoff', async () => {
      const resolvedAgain = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      await owner.conversation.update({
        where: { id: resolvedAgain.conversationId },
        data: { resolvedAt: daysAgo(2) }
      })
      const archivedAgain = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.ARCHIVED,
        lastMessageAt: daysAgo(800)
      })
      await owner.conversation.update({
        where: { id: archivedAgain.conversationId },
        data: { archivedAt: daysAgo(2) }
      })

      await enforcer.enforce(ctx.storeA.id)

      for (const kept of [resolvedAgain, archivedAgain]) {
        expect(await owner.conversation.count({ where: { id: kept.conversationId } })).toBe(1)
        expect(await storage.head(kept.key)).not.toBeNull()
      }
    })

    it('does not move the updated_at of the order whose conversation link it removes', async () => {
      const old = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      const order = await createOrder(owner, { storeId: ctx.storeA.id })
      await owner.order.update({
        where: { id: order.id },
        data: { conversationId: old.conversationId }
      })
      const before = await owner.order.findUniqueOrThrow({ where: { id: order.id } })

      await enforcer.enforce(ctx.storeA.id)

      const after = await owner.order.findUniqueOrThrow({ where: { id: order.id } })
      expect(after.conversationId).toBeNull()
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime())
    })

    it('keeps what is inside the window, and what is not finished however old', async () => {
      const recent = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(100)
      })
      const open = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.OPEN,
        lastMessageAt: daysAgo(900)
      })
      const spam = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.SPAM,
        lastMessageAt: daysAgo(900)
      })

      await enforcer.enforce(ctx.storeA.id)

      for (const kept of [recent, open, spam]) {
        expect(await owner.conversation.count({ where: { id: kept.conversationId } })).toBe(1)
        expect(await storage.head(kept.key)).not.toBeNull()
      }
    })

    it('measures a conversation with no message from its creation', async () => {
      const silent = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        status: ConversationStatus.ARCHIVED,
        lastMessageAt: null
      })
      await owner.conversation.update({
        where: { id: silent.id },
        data: { createdAt: daysAgo(800) }
      })

      await enforcer.enforce(ctx.storeA.id)

      expect(await owner.conversation.count({ where: { id: silent.id } })).toBe(0)
    })

    it('uses the window of the store: a shorter one deletes what the default keeps', async () => {
      const aged = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(100)
      })
      await owner.retentionSettings.create({
        data: {
          storeId: ctx.storeA.id,
          conversationDays: 60,
          mediaDays: 365,
          analyticsDays: 395,
          notificationDays: 90
        }
      })

      await enforcer.enforce(ctx.storeA.id)

      expect(await owner.conversation.count({ where: { id: aged.conversationId } })).toBe(0)
    })

    it('never touches another store, whatever the age of what it holds', async () => {
      const other = await conversationWithFile(ctx.storeB.id, {
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(3000)
      })
      const event = await owner.analyticsEvent.create({
        data: { storeId: ctx.storeB.id, event: 'test.old', data: {}, date: daysAgo(3000) }
      })
      const note = await owner.notification.create({
        data: {
          userId: ctx.adminB.id,
          storeId: ctx.storeB.id,
          type: 'test',
          severity: 'info',
          messageKey: 'test.old',
          readAt: daysAgo(3000),
          createdAt: daysAgo(3000)
        }
      })

      await enforcer.enforce(ctx.storeA.id)

      expect(await owner.conversation.count({ where: { id: other.conversationId } })).toBe(1)
      expect(await storage.head(other.key)).not.toBeNull()
      expect(await owner.analyticsEvent.count({ where: { id: event.id } })).toBe(1)
      expect(await owner.notification.count({ where: { id: note.id } })).toBe(1)
    })

    it('deletes a message file past mediaDays and leaves its message, and keeps a younger one', async () => {
      const kept = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.OPEN,
        lastMessageAt: new Date()
      })
      const aged = await conversationWithFile(ctx.storeA.id, {
        status: ConversationStatus.OPEN,
        lastMessageAt: new Date()
      })
      await owner.media.update({ where: { id: aged.mediaId }, data: { createdAt: daysAgo(400) } })

      const report = await enforcer.enforce(ctx.storeA.id)

      expect(report.media).toBeGreaterThanOrEqual(1)
      expect(await owner.media.count({ where: { id: aged.mediaId } })).toBe(0)
      expect(await storage.head(aged.key)).toBeNull()
      expect(await storage.head(aged.thumb)).toBeNull()
      expect(await owner.message.count({ where: { id: aged.messageId } })).toBe(1)
      expect(await owner.media.count({ where: { id: kept.mediaId } })).toBe(1)
    })

    it('never deletes an object outside the store, even if a variants column points there', async () => {
      const foreign = await putObject(
        StorageKeys.message(ctx.storeB.id, randomUUID(), 'foreign.txt')
      )
      const mediaId = randomUUID()
      const own = await putObject(StorageKeys.message(ctx.storeA.id, mediaId, 'own.txt'))
      const conversation = await createConversationOf(owner, {
        storeId: ctx.storeA.id,
        status: ConversationStatus.RESOLVED,
        lastMessageAt: daysAgo(800)
      })
      const message = await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id
      })
      await owner.media.create({
        data: {
          id: mediaId,
          storeId: ctx.storeA.id,
          purpose: MediaPurpose.MESSAGE,
          messageId: message.id,
          key: own,
          variants: { [ImageVariants.THUMB]: foreign },
          filename: 'own.txt',
          contentType: 'text/plain',
          fileSize: 1
        }
      })

      await enforcer.enforce(ctx.storeA.id)

      expect(await storage.head(own)).toBeNull()
      expect(await storage.head(foreign)).not.toBeNull()
    })

    it('deletes analytics events past their window and read notifications past theirs, never an unread one', async () => {
      const [oldEvent, newEvent] = await Promise.all([
        owner.analyticsEvent.create({
          data: { storeId: ctx.storeA.id, event: 'test.old', data: {}, date: daysAgo(500) }
        }),
        owner.analyticsEvent.create({
          data: { storeId: ctx.storeA.id, event: 'test.new', data: {}, date: daysAgo(10) }
        })
      ])
      const note = (over: { readAt: Date | null; createdAt: Date }) =>
        owner.notification.create({
          data: {
            userId: ctx.adminA.id,
            storeId: ctx.storeA.id,
            type: 'test',
            severity: 'info',
            messageKey: 'test.note',
            ...over
          }
        })
      const readOld = await note({ readAt: daysAgo(100), createdAt: daysAgo(120) })
      const unreadOld = await note({ readAt: null, createdAt: daysAgo(120) })
      const readNew = await note({ readAt: daysAgo(1), createdAt: daysAgo(5) })

      const report = await enforcer.enforce(ctx.storeA.id)

      expect(report.analyticsEvents).toBeGreaterThanOrEqual(1)
      expect(await owner.analyticsEvent.count({ where: { id: oldEvent.id } })).toBe(0)
      expect(await owner.analyticsEvent.count({ where: { id: newEvent.id } })).toBe(1)
      expect(await owner.notification.count({ where: { id: readOld.id } })).toBe(0)
      expect(await owner.notification.count({ where: { id: unreadOld.id } })).toBe(1)
      expect(await owner.notification.count({ where: { id: readNew.id } })).toBe(1)
    })

    it('leaves the orders of the store alone, however old', async () => {
      const customer = await createCustomer(owner, { storeId: ctx.storeA.id })
      await owner.customer.update({
        where: { id: customer.id },
        data: { createdAt: daysAgo(4000) }
      })

      await enforcer.enforce(ctx.storeA.id)

      expect(await owner.customer.count({ where: { id: customer.id } })).toBe(1)
    })

    // What a run deletes is recorded with each batch, in its unit (Step 7.3): the entry of the run is written at the end, and a process
    // killed before it left deletions with no record
    describe('the record of each batch', () => {
      const entries = async (since: Date) =>
        (
          await owner.auditLog.findMany({
            where: {
              action: AuditAction.RETENTION_BATCH_DELETED,
              storeId: ctx.storeA.id,
              timestamp: { gte: since }
            },
            select: { userId: true, resourceId: true, metadata: true }
          })
        ).map(entry => entry.metadata as { category: string; count: number })
      const countOf = async (since: Date, category: RetentionCategoryName) =>
        (await entries(since))
          .filter(entry => entry.category === category)
          .reduce((sum, entry) => sum + entry.count, 0)

      async function refusing<T>(
        category: string,
        work: () => Promise<T>,
        also = 'true'
      ): Promise<T> {
        const name = `refuse_audit_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        try {
          await owner.$executeRawUnsafe(
            `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
          )
          await owner.$executeRawUnsafe(
            `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = '${AuditAction.RETENTION_BATCH_DELETED}' AND NEW.store_id = '${ctx.storeA.id}' AND NEW.metadata ->> 'category' = '${category}' AND ${also}) EXECUTE FUNCTION ${name}()`
          )
          return await work()
        } finally {
          await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`)
          await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
        }
      }

      // One thing past its window for each category, and how to know it is still there
      const seeds: Record<RetentionCategoryName, () => Promise<() => Promise<number>>> = {
        [RetentionCategory.CONVERSATIONS]: async () => {
          const old = await conversationWithFile(ctx.storeA.id, {
            status: ConversationStatus.RESOLVED,
            lastMessageAt: daysAgo(800)
          })
          return () => owner.conversation.count({ where: { id: old.conversationId } })
        },
        [RetentionCategory.MEDIA]: async () => {
          const live = await conversationWithFile(ctx.storeA.id, {
            status: ConversationStatus.OPEN,
            lastMessageAt: new Date()
          })
          await owner.media.update({
            where: { id: live.mediaId },
            data: { createdAt: daysAgo(800) }
          })
          return () => owner.media.count({ where: { id: live.mediaId } })
        },
        [RetentionCategory.ORDER_DOCUMENTS]: async () => {
          const madeAt = new Date(orderDocumentCutoff(new Date()).getTime() - DAY_MS)
          const order = await createOrder(owner, { storeId: ctx.storeA.id })
          await owner.order.update({ where: { id: order.id }, data: { createdAt: madeAt } })
          const mediaId = randomUUID()
          const key = await putObject(StorageKeys.message(ctx.storeA.id, mediaId, 'summary.pdf'))
          await owner.media.create({
            data: {
              id: mediaId,
              storeId: ctx.storeA.id,
              purpose: MediaPurpose.ORDER,
              orderId: order.id,
              key,
              createdAt: madeAt,
              filename: 'summary.pdf',
              contentType: 'application/pdf',
              fileSize: 1
            }
          })
          return () => owner.media.count({ where: { id: mediaId } })
        },
        [RetentionCategory.ANALYTICS_EVENTS]: async () => {
          const event = await owner.analyticsEvent.create({
            data: { storeId: ctx.storeA.id, event: 'test.old', data: {}, date: daysAgo(500) }
          })
          return () => owner.analyticsEvent.count({ where: { id: event.id } })
        },
        [RetentionCategory.NOTIFICATIONS]: async () => {
          const note = await owner.notification.create({
            data: {
              userId: ctx.adminA.id,
              storeId: ctx.storeA.id,
              type: 'test',
              severity: 'info',
              messageKey: 'test.note',
              readAt: daysAgo(100),
              createdAt: daysAgo(120)
            }
          })
          return () => owner.notification.count({ where: { id: note.id } })
        }
      }

      it.each(Object.values(RetentionCategory))(
        'keeps the rows of %s whose entry cannot be written, fails the run, and deletes and records them the next one',
        async category => {
          await enforcer.enforce(ctx.storeA.id)
          const left = await seeds[category]()
          const since = new Date()

          await refusing(category, () =>
            expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow(category)
          )

          expect(await left()).toBe(1)
          expect(await countOf(since, category)).toBe(0)

          await enforcer.enforce(ctx.storeA.id)
          expect(await left()).toBe(0)
          expect(await countOf(since, category)).toBe(1)
        }
      )

      it('goes on with the other categories when one cannot be recorded', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const conversation = await seeds[RetentionCategory.CONVERSATIONS]()
        const notification = await seeds[RetentionCategory.NOTIFICATIONS]()
        const since = new Date()

        await refusing(RetentionCategory.CONVERSATIONS, () =>
          expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow()
        )

        expect(await conversation()).toBe(1)
        expect(await notification()).toBe(0)
        expect(await countOf(since, RetentionCategory.NOTIFICATIONS)).toBe(1)
      })

      it('stops after three conversations in a row whose entry cannot be written', async () => {
        await enforcer.enforce(ctx.storeA.id)
        for (let at = 0; at < 5; at += 1) await seeds[RetentionCategory.CONVERSATIONS]()
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await refusing(RetentionCategory.CONVERSATIONS, () =>
            expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow()
          )
          // The batch, and three of them alone
          expect(spy).toHaveBeenCalledTimes(1 + RetentionRun.MAX_RECORD_REFUSALS_IN_A_ROW)
        } finally {
          spy.mockRestore()
        }
        await enforcer.enforce(ctx.storeA.id)
      })

      // A success between two refusals starts the count again: only several in a row stop the batch
      it('tries the whole batch when its refused entries do not come in a row, and fails at the end', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const old: (() => Promise<number>)[] = []
        for (let at = 0; at < 8; at += 1) old.push(await seeds[RetentionCategory.CONVERSATIONS]())
        const turn = `refuse_turn_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await owner.$executeRawUnsafe(`CREATE SEQUENCE ${turn}`)
          await owner.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE ${turn} TO PUBLIC`)
          // The whole batch, and every other one tried alone
          await refusing(
            RetentionCategory.CONVERSATIONS,
            () => expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow(),
            `((NEW.metadata ->> 'count')::int > 1 OR nextval('${turn}') % 2 = 1)`
          )
          expect(spy).toHaveBeenCalledTimes(1 + old.length)
        } finally {
          spy.mockRestore()
          await owner.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${turn}`)
        }
        const left = await Promise.all(old.map(count => count()))
        expect(left.reduce((sum, count) => sum + count, 0)).toBe(4)
        await enforcer.enforce(ctx.storeA.id)
      })

      // Conversations oldest first, one second apart, so the run tries them in this order
      async function oldConversations(many: number) {
        const made = []
        for (let at = 0; at < many; at += 1) {
          made.push(
            await conversationWithFile(ctx.storeA.id, {
              status: ConversationStatus.RESOLVED,
              lastMessageAt: daysAgo(900),
              createdAt: new Date(daysAgo(900).getTime() + at * 1000)
            })
          )
        }
        return made
      }
      async function refusingDelete<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
        const name = `refuse_delete_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        try {
          await owner.$executeRawUnsafe(
            `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
          )
          await owner.$executeRawUnsafe(
            `CREATE TRIGGER ${name} BEFORE DELETE ON conversations FOR EACH ROW WHEN (OLD.id = '${conversationId}') EXECUTE FUNCTION ${name}()`
          )
          return await work()
        } finally {
          await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON conversations`)
          await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
        }
      }
      // Refuses the entry of a whole batch, and of the conversations tried alone the ones at those turns (from 1)
      async function refusingTurns<T>(turns: number[], work: () => Promise<T>): Promise<T> {
        const turn = `refuse_turn_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        try {
          await owner.$executeRawUnsafe(`CREATE SEQUENCE ${turn}`)
          await owner.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE ${turn} TO PUBLIC`)
          return await refusing(
            RetentionCategory.CONVERSATIONS,
            work,
            `CASE WHEN (NEW.metadata ->> 'count')::int > 1 THEN true ELSE nextval('${turn}') IN (${turns.join(', ')}) END`
          )
        } finally {
          await owner.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${turn}`)
        }
      }
      const countedByTheRun = async (since: Date) => {
        const [entry] = await waitForAuditEntries(owner, {
          action: AuditAction.RETENTION_RUN,
          storeId: ctx.storeA.id,
          timestamp: { gte: since }
        })
        return (entry?.metadata as { counts: Record<string, number> }).counts['conversations']
      }

      it('succeeds when a conversation is refused for a reason that is not the audit log', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const [stuck, other] = await oldConversations(2)
        await refusingDelete(stuck?.conversationId ?? '', async () => {
          const report = await enforcer.enforce(ctx.storeA.id)
          expect(report.conversations).toBe(1)
        })
        expect(await owner.conversation.count({ where: { id: other?.conversationId ?? '' } })).toBe(
          0
        )
        await enforcer.enforce(ctx.storeA.id)
      })

      // Alone: refused entry, refused delete (the count starts again), refused entry, refused entry, recorded
      it('starts the count again after a conversation refused for another reason', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const made = await oldConversations(5)
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await refusingDelete(made[1]?.conversationId ?? '', () =>
            refusingTurns([1, 3, 4], () =>
              expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow()
            )
          )
          expect(spy).toHaveBeenCalledTimes(1 + made.length)
        } finally {
          spy.mockRestore()
        }
        await enforcer.enforce(ctx.storeA.id)
      })

      it('counts what was deleted before the category stopped, after three in a row', async () => {
        await enforcer.enforce(ctx.storeA.id)
        await oldConversations(5)
        const since = new Date()

        await refusingTurns([2, 3, 4], () =>
          expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow()
        )

        expect(await countedByTheRun(since)).toBe(1)
        await enforcer.enforce(ctx.storeA.id)
      })

      it('counts what was deleted by a category that failed at the end', async () => {
        await enforcer.enforce(ctx.storeA.id)
        await oldConversations(3)
        const since = new Date()

        await refusingTurns([2], () => expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow())

        expect(await countedByTheRun(since)).toBe(2)
        await enforcer.enforce(ctx.storeA.id)
      })

      // What a unit out of its time looks like: the insert fails for the whole batch and not for one of them
      it('deletes one at a time when the entry fails for the batch only', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const first = await seeds[RetentionCategory.CONVERSATIONS]()
        const second = await seeds[RetentionCategory.CONVERSATIONS]()
        const since = new Date()

        await refusing(
          RetentionCategory.CONVERSATIONS,
          () => enforcer.enforce(ctx.storeA.id),
          `(NEW.metadata ->> 'count')::int > 1`
        )

        expect((await first()) + (await second())).toBe(0)
        expect(await countOf(since, RetentionCategory.CONVERSATIONS)).toBe(2)
      })

      // The entry goes first: written after the deletes, every unit that ran out of time would fail on it and read as a refused audit log
      it('writes the entry of a batch of conversations before deleting them', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const old = await conversationWithFile(ctx.storeA.id, {
          status: ConversationStatus.RESOLVED,
          lastMessageAt: daysAgo(800)
        })
        const audit = app.get(AuditService)
        const real = audit.logInTransaction.bind(audit)
        const seen: number[] = []
        // Asked on the connection of the unit, which sees its own deletes
        const spy = jest.spyOn(audit, 'logInTransaction').mockImplementation(async entry => {
          seen.push(await worker.client.conversation.count({ where: { id: old.conversationId } }))
          await real(entry)
        })
        try {
          await enforcer.enforce(ctx.storeA.id)
        } finally {
          spy.mockRestore()
        }

        expect(seen[0]).toBe(1)
        expect(await owner.conversation.count({ where: { id: old.conversationId } })).toBe(0)
      })

      // The batch is refused for a row of it, so it goes one at a time: an entry refused there must fail the category, not skip the row
      it('fails the category when the entry of a conversation tried alone cannot be written', async () => {
        await enforcer.enforce(ctx.storeA.id)
        const stuck = await conversationWithFile(ctx.storeA.id, {
          status: ConversationStatus.RESOLVED,
          lastMessageAt: daysAgo(900),
          createdAt: daysAgo(900)
        })
        const other = await seeds[RetentionCategory.CONVERSATIONS]()
        const name = `refuse_delete_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        try {
          await owner.$executeRawUnsafe(
            `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
          )
          await owner.$executeRawUnsafe(
            `CREATE TRIGGER ${name} BEFORE DELETE ON conversations FOR EACH ROW WHEN (OLD.id = '${stuck.conversationId}') EXECUTE FUNCTION ${name}()`
          )

          await refusing(
            RetentionCategory.CONVERSATIONS,
            () =>
              expect(enforcer.enforce(ctx.storeA.id)).rejects.toThrow(
                RetentionCategory.CONVERSATIONS
              ),
            `NEW.metadata ->> 'count' = '1'`
          )

          expect(await other()).toBe(1)
        } finally {
          await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON conversations`)
          await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
          await enforcer.enforce(ctx.storeA.id)
        }
      })

      // A process that is killed runs nothing after the commit that deleted
      it.each(Object.values(RetentionCategory))(
        'has the entry of %s as soon as their deletion is committed, even if the process dies right then',
        async category => {
          await enforcer.enforce(ctx.storeA.id)
          const left = await seeds[category]()
          const since = new Date()
          const real = new JobContext(worker)
          let died: () => void = () => undefined
          const death = new Promise<void>(resolve => (died = resolve))
          const dying = {
            forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
              const result = (await real.forStore(...args)) as T
              if ((await left()) !== 0) return result
              died()
              return new Promise<T>(() => undefined)
            }
          } as unknown as JobContext

          void new StoreRetentionEnforcer(
            worker,
            storage,
            logger,
            dying,
            app.get(AuditService)
          ).enforce(ctx.storeA.id)
          await death

          expect(await countOf(since, category)).toBe(1)
        }
      )

      it('records the category and the count, with the store and no user', async () => {
        await enforcer.enforce(ctx.storeA.id)
        await seeds[RetentionCategory.NOTIFICATIONS]()
        const since = new Date()

        await enforcer.enforce(ctx.storeA.id)

        const written = await owner.auditLog.findMany({
          where: {
            action: AuditAction.RETENTION_BATCH_DELETED,
            storeId: ctx.storeA.id,
            timestamp: { gte: since }
          },
          select: { userId: true, resourceType: true, resourceId: true, metadata: true }
        })
        expect(written).toEqual([
          {
            userId: null,
            resourceType: RetentionResourceTypes.STORE,
            resourceId: ctx.storeA.id,
            metadata: { category: RetentionCategory.NOTIFICATIONS, count: 1 }
          }
        ])
      })
    })

    // The documents of an order past the legal period of the books (TDD_05 §10.3): a sweep, with the periods in calendar years
    describe('the documents of orders past the legal period', () => {
      const now = new Date()
      const cutoff = orderDocumentCutoff(now)
      const tenYearsAndADay = new Date(cutoff.getTime() - DAY_MS)
      const nineYearsElevenMonths = new Date(cutoff.getTime() + 30 * DAY_MS)

      // A document of an order, both made at `madeAt`, with its object in the bucket
      async function orderDocumentMadeAt(
        storeId: string,
        madeAt: Date,
        purpose: string = MediaPurpose.ORDER
      ) {
        const order = await createOrder(owner, { storeId })
        await owner.order.update({ where: { id: order.id }, data: { createdAt: madeAt } })
        const mediaId = randomUUID()
        const key = await putObject(StorageKeys.message(storeId, mediaId, 'summary.pdf'))
        await owner.media.create({
          data: {
            id: mediaId,
            storeId,
            purpose,
            orderId: order.id,
            key,
            createdAt: madeAt,
            filename: 'summary.pdf',
            contentType: 'application/pdf',
            fileSize: 1
          }
        })
        return { orderId: order.id, mediaId, key }
      }

      const rowExists = async (mediaId: string) =>
        (await owner.media.count({ where: { id: mediaId } })) === 1

      it('deletes the document of ten years and a day, with its object, and keeps the one of nine years and eleven months', async () => {
        const old = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const young = await orderDocumentMadeAt(ctx.storeA.id, nineYearsElevenMonths)

        const report = await enforcer.enforce(ctx.storeA.id, now)

        expect(report.orderDocuments).toBe(1)
        expect(await rowExists(old.mediaId)).toBe(false)
        expect(await storage.head(old.key)).toBeNull()
        expect(await rowExists(young.mediaId)).toBe(true)
        expect(await storage.head(young.key)).not.toBeNull()
        // The order itself is never touched
        expect(await owner.order.count({ where: { id: old.orderId } })).toBe(1)
      })

      it('keeps a document and an order of seven, eight and nine years (CT art. 147: ten years from the issue)', async () => {
        const kept = []
        for (const years of [7, 8, 9]) {
          const madeAt = new Date(now.getTime())
          madeAt.setUTCFullYear(madeAt.getUTCFullYear() - years)
          madeAt.setUTCDate(madeAt.getUTCDate() - 1)
          kept.push(await orderDocumentMadeAt(ctx.storeA.id, madeAt))
        }

        const report = await enforcer.enforce(ctx.storeA.id, now)

        expect(report.orderDocuments).toBe(0)
        for (const document of kept) {
          expect(await rowExists(document.mediaId)).toBe(true)
          expect(await storage.head(document.key)).not.toBeNull()
        }
      })

      it('keeps a document that is old when its ORDER is not (the later of the two dates rules)', async () => {
        const document = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        await owner.order.update({
          where: { id: document.orderId },
          data: { createdAt: nineYearsElevenMonths }
        })

        await enforcer.enforce(ctx.storeA.id, now)

        expect(await rowExists(document.mediaId)).toBe(true)
      })

      it('is the same for an order of a customer that was erased', async () => {
        const document = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const order = await owner.order.findUniqueOrThrow({
          where: { id: document.orderId },
          select: { customerId: true }
        })
        await owner.customer.update({
          where: { id: order.customerId },
          data: { erasedAt: new Date() }
        })

        await enforcer.enforce(ctx.storeA.id, now)

        expect(await rowExists(document.mediaId)).toBe(false)
      })

      it('never deletes the document of an order that has a fiscal document, of any status', async () => {
        const document = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        await owner.fiscalDocument.create({
          data: {
            organizationId: ctx.orgA.id,
            storeId: ctx.storeA.id,
            orderId: document.orderId,
            receiverEncrypted: unopenableSealed('x'),
            providerId: 'test-provider',
            environment: 'sandbox',
            issuerSnapshot: {},
            linesSnapshot: [],
            sequenceNumber: 700_000 + (await owner.fiscalDocument.count()),
            documentType: 'pending',
            status: FiscalDocumentStatus.VOIDED,
            voidReason: 'test',
            voidedAt: new Date(),
            totalCents: 100,
            taxCents: 0
          }
        })

        const report = await enforcer.enforce(ctx.storeA.id, now)

        expect(report.orderDocuments).toBe(0)
        expect(report.orderDocumentsHeld).toBeGreaterThanOrEqual(1)
        expect(await rowExists(document.mediaId)).toBe(true)
        expect(await storage.head(document.key)).not.toBeNull()
      })

      it('cannot meet a file of an order that is the evidence of a fiscal document: the database refuses that row, and the sweep names the owner columns as a second guard', async () => {
        const evidence = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const other = await orderDocumentMadeAt(ctx.storeA.id, nineYearsElevenMonths)
        const document = await owner.fiscalDocument.create({
          data: {
            organizationId: ctx.orgA.id,
            storeId: ctx.storeA.id,
            orderId: other.orderId,
            receiverEncrypted: unopenableSealed('x'),
            providerId: 'test-provider',
            environment: 'sandbox',
            issuerSnapshot: {},
            linesSnapshot: [],
            sequenceNumber: 800_000 + (await owner.fiscalDocument.count()),
            documentType: 'pending',
            status: FiscalDocumentStatus.VOIDED,
            voidReason: 'test',
            voidedAt: new Date(),
            totalCents: 100,
            taxCents: 0
          },
          select: { id: true }
        })

        // chk_media_fiscal_evidence: a fiscal document owns only a file whose purpose is its evidence
        await expect(
          owner.media.update({
            where: { id: evidence.mediaId },
            data: { fiscalDocumentId: document.id }
          })
        ).rejects.toThrow(/chk_media_fiscal_evidence/)
        // The file stays what it was: an order document of an old order, and the sweep takes it
        await enforcer.enforce(ctx.storeA.id, now)
        expect(await rowExists(evidence.mediaId)).toBe(false)
      })

      it('never deletes the document of an order whose sale is in a period with a legal book taken, and takes the one of a period with none', async () => {
        const sealed = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const open = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const fixture = await createFinanceFixture(owner, ctx.orgA.id)
        const openPeriodId = await createPeriod(owner, ctx.orgA.id, 2026, 10)
        await postTestEntry(
          owner,
          simpleEntry(fixture, 1000, {
            sourceType: FinanceSourceType.ORDER,
            sourceId: sealed.orderId,
            idempotencyKey: `order:${sealed.orderId}:sale`
          })
        )
        await postTestEntry(
          owner,
          simpleEntry(fixture, 1000, {
            periodId: openPeriodId,
            entryDate: '2026-10-10',
            sourceType: FinanceSourceType.ORDER,
            sourceId: open.orderId,
            idempotencyKey: `order:${open.orderId}:sale`
          })
        )
        // A legal book taken for the period of the first entry only (a book that is taken is frozen for ever: the database refuses to change it)
        await owner.financeBookSnapshot.create({
          data: {
            organizationId: ctx.orgA.id,
            periodId: fixture.periodId,
            bookKind: LegalBookKind.SALES_CONSUMERS,
            layoutVersion: 0,
            closedAt: new Date(),
            book: {},
            contentSha256: 'a'.repeat(64),
            createdBy: 'test'
          }
        })

        const report = await enforcer.enforce(ctx.storeA.id, now)

        expect(await rowExists(sealed.mediaId)).toBe(true)
        expect(await storage.head(sealed.key)).not.toBeNull()
        expect(await rowExists(open.mediaId)).toBe(false)
        expect(report.orderDocumentsHeld).toBeGreaterThanOrEqual(1)
      })

      it('leaves the row when the bucket refuses, and takes it on the next run (the bucket first, the row after)', async () => {
        const document = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const failing = jest
          .spyOn(storage, 'delete')
          .mockRejectedValueOnce(new Error('bucket down'))

        const first = await enforcer.enforce(ctx.storeA.id, now)
        failing.mockRestore()

        expect(first.orderDocuments).toBe(0)
        expect(await rowExists(document.mediaId)).toBe(true)

        const second = await enforcer.enforce(ctx.storeA.id, now)
        expect(second.orderDocuments).toBe(1)
        expect(await rowExists(document.mediaId)).toBe(false)
        expect(await storage.head(document.key)).toBeNull()
      })

      it('is idempotent, and finishes a row whose object is already gone', async () => {
        const document = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        await storage.delete(document.key)

        const first = await enforcer.enforce(ctx.storeA.id, now)
        const again = await enforcer.enforce(ctx.storeA.id, now)

        expect(first.orderDocuments).toBe(1)
        expect(again.orderDocuments).toBe(0)
      })

      it('touches the documents of no other store', async () => {
        const mine = await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)
        const theirs = await orderDocumentMadeAt(ctx.storeB.id, tenYearsAndADay)

        await enforcer.enforce(ctx.storeA.id, now)

        expect(await rowExists(mine.mediaId)).toBe(false)
        expect(await rowExists(theirs.mediaId)).toBe(true)
        expect(await storage.head(theirs.key)).not.toBeNull()
      })

      it('is not reached by the nightly category of the files of messages: a file with an owner stays even when it says it is a message file', async () => {
        const document = await orderDocumentMadeAt(
          ctx.storeA.id,
          daysAgo(800),
          MediaPurpose.MESSAGE
        )

        await enforcer.enforce(ctx.storeA.id, now)

        expect(await rowExists(document.mediaId)).toBe(true)
      })

      it('writes the count in the entry of the run, and no id or text', async () => {
        const startedAt = new Date()
        await orderDocumentMadeAt(ctx.storeA.id, tenYearsAndADay)

        await enforcer.enforce(ctx.storeA.id, now)

        const [entry] = await waitForAuditEntries(owner, {
          action: AuditAction.RETENTION_RUN,
          storeId: ctx.storeA.id,
          timestamp: { gte: startedAt }
        })
        const metadata = entry?.metadata as { counts: Record<string, number> }
        expect(metadata.counts['orderDocuments']).toBe(1)
      })
    })
  })

  describe('of the platform (PlatformCleaner)', () => {
    // A clock in 2001: only the rows this suite makes, dated before it, are past their date
    const now = new Date('2001-06-15T12:00:00Z')

    it('writes one system entry with no store and the counts of the run', async () => {
      const startedAt = new Date()
      await owner.session.create({
        data: {
          userId: ctx.adminA.id,
          familyId: randomUUID(),
          refreshTokenHash: randomUUID(),
          expiresAt: daysAgo(1, now),
          familyExpiresAt: daysAgo(1, now)
        }
      })

      const report = await cleaner.run(now)

      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.PLATFORM_CLEANUP_RUN,
        timestamp: { gte: startedAt }
      })
      const entry = entries.find(
        candidate =>
          (candidate.metadata as { counts?: { sessions?: number } } | null)?.counts?.sessions ===
          report.sessions
      )
      expect(entry).toMatchObject({
        userId: null,
        storeId: null,
        organizationId: null,
        resourceType: RetentionResourceTypes.PLATFORM
      })
      expect(entry?.metadata).toMatchObject({ failed: [] })
      expect(report.sessions).toBeGreaterThanOrEqual(1)
    })

    it('deletes the sessions past expiresAt and keeps the live ones', async () => {
      const make = (expiresAt: Date) =>
        owner.session.create({
          data: {
            userId: ctx.adminA.id,
            familyId: randomUUID(),
            refreshTokenHash: randomUUID(),
            expiresAt,
            familyExpiresAt: expiresAt
          }
        })
      const expired = await make(daysAgo(1, now))
      const live = await make(new Date('2001-07-01T00:00:00Z'))

      const report = await cleaner.run(now)

      expect(report.sessions).toBeGreaterThanOrEqual(1)
      expect(await owner.session.count({ where: { id: expired.id } })).toBe(0)
      expect(await owner.session.count({ where: { id: live.id } })).toBe(1)
    })

    it('deletes expired tokens and those used a day ago, and keeps a live one and one used now', async () => {
      const make = (over: { expiresAt: Date; usedAt?: Date }) =>
        owner.verificationToken.create({
          data: {
            type: 'magic_link',
            tokenHash: randomUUID(),
            userId: ctx.adminA.id,
            ...over
          }
        })
      const expired = await make({ expiresAt: daysAgo(1, now) })
      const usedLongAgo = await make({
        expiresAt: new Date('2001-12-01T00:00:00Z'),
        usedAt: daysAgo(2, now)
      })
      const live = await make({ expiresAt: new Date('2001-12-01T00:00:00Z') })
      const usedJustNow = await make({
        expiresAt: new Date('2001-12-01T00:00:00Z'),
        usedAt: new Date(now.getTime() - 60_000)
      })

      await cleaner.run(now)

      const left = await owner.verificationToken.findMany({
        where: { id: { in: [expired.id, usedLongAgo.id, live.id, usedJustNow.id] } },
        select: { id: true }
      })
      expect(left.map(token => token.id).sort()).toEqual([live.id, usedJustNow.id].sort())
    })

    it('deletes the invitations expired for more than the grace, whatever their store, and keeps the rest', async () => {
      const make = async (
        storeId: string,
        over: { expiresAt: Date; status?: InvitationStatus }
      ): Promise<string> => {
        const made = await createInvitation(owner, { storeId, prefix })
        await owner.invitation.update({ where: { id: made.id }, data: over })
        return made.id
      }
      const grace = PlatformCleanup.EXPIRED_INVITATION_GRACE_DAYS
      const longGone = await make(ctx.storeA.id, { expiresAt: daysAgo(grace + 1, now) })
      const longGoneOther = await make(ctx.storeB.id, { expiresAt: daysAgo(grace + 1, now) })
      const markedExpired = await make(ctx.storeA.id, {
        expiresAt: daysAgo(grace + 1, now),
        status: InvitationStatus.EXPIRED
      })
      // Exactly at the grace is not past it
      const atTheEdge = await make(ctx.storeA.id, { expiresAt: daysAgo(grace, now) })
      const justExpired = await make(ctx.storeA.id, { expiresAt: daysAgo(1, now) })
      const live = await make(ctx.storeA.id, { expiresAt: new Date('2001-12-01T00:00:00Z') })
      // What a person did with an invitation is history, however old: accepted and revoked are not "expired"
      const accepted = await make(ctx.storeA.id, {
        expiresAt: daysAgo(grace + 1, now),
        status: InvitationStatus.ACCEPTED
      })
      const revoked = await make(ctx.storeA.id, {
        expiresAt: daysAgo(grace + 1, now),
        status: InvitationStatus.REVOKED
      })

      const report = await cleaner.run(now)

      expect(report.invitations).toBeGreaterThanOrEqual(3)
      const left = await owner.invitation.findMany({
        where: {
          id: {
            in: [
              longGone,
              longGoneOther,
              markedExpired,
              atTheEdge,
              justExpired,
              live,
              accepted,
              revoked
            ]
          }
        },
        select: { id: true }
      })
      expect(left.map(row => row.id).sort()).toEqual(
        [atTheEdge, justExpired, live, accepted, revoked].sort()
      )
    })

    it('deletes no answer to the cookie banner while the sweep is off (the default), however old', async () => {
      const old = await owner.cookieConsent.create({
        data: {
          visitorId: `${prefix}-off`,
          categories: { functional: true, analytics: false, marketing: false },
          policyVersion: 'test',
          createdAt: daysAgo(PlatformCleanup.COOKIE_CONSENT_RETENTION_DAYS + 1, now)
        },
        select: { id: true }
      })
      try {
        const report = await cleaner.run(now)
        expect(report.cookieConsents).toBe(0)
        expect(await owner.cookieConsent.count({ where: { id: old.id } })).toBe(1)
        // The same row goes once the sweep is on, so the case above is the switch and not a row that was never old enough
        await cookieCleaner.run(now)
        expect(await owner.cookieConsent.count({ where: { id: old.id } })).toBe(0)
      } finally {
        await owner.cookieConsent.deleteMany({ where: { id: old.id } })
      }
    })

    it('with the sweep turned on deletes the answers to the cookie banner past the retention, the newest of a visitor too, and keeps the rest', async () => {
      const days = PlatformCleanup.COOKIE_CONSENT_RETENTION_DAYS
      const answer = async (visitor: string, createdAt: Date): Promise<string> =>
        (
          await owner.cookieConsent.create({
            data: {
              visitorId: `${prefix}-${visitor}`,
              categories: { functional: true, analytics: false, marketing: false },
              policyVersion: 'test',
              createdAt
            },
            select: { id: true }
          })
        ).id
      // A visitor who changed their mind: the old answer is past the window and goes, the new one stays
      const replaced = await answer('a', daysAgo(days + 30, now))
      const replacement = await answer('a', daysAgo(10, now))
      // A visitor who never came back: the only answer is past the window, so it goes too (the choice it proves expired long ago)
      const abandoned = await answer('b', daysAgo(days + 1, now))
      // Exactly at the window is not past it
      const atTheEdge = await answer('c', daysAgo(days, now))
      const recent = await answer('d', daysAgo(1, now))
      const all = [replaced, replacement, abandoned, atTheEdge, recent]

      const report = await cookieCleaner.run(now)

      expect(report.cookieConsents).toBeGreaterThanOrEqual(2)
      const left = await owner.cookieConsent.findMany({
        where: { id: { in: all } },
        select: { id: true }
      })
      expect(left.map(row => row.id).sort()).toEqual([replacement, atTheEdge, recent].sort())
      // And it is idempotent: a second run finds nothing of these to take
      await cookieCleaner.run(now)
      expect(await owner.cookieConsent.count({ where: { id: { in: all } } })).toBe(3)
      await owner.cookieConsent.deleteMany({
        where: { id: { in: [replacement, atTheEdge, recent] } }
      })
    })

    it('deletes the deliveries of a webhook past thirty days and the hours of the rollup past ninety', async () => {
      const webhook = await createWebhook(owner, { storeId: ctx.storeA.id })
      const delivery = (createdAt: Date) =>
        owner.webhookDelivery.create({
          data: {
            webhookId: webhook.id,
            event: 'order.created',
            durationMs: 1,
            success: true,
            createdAt
          }
        })
      const oldDelivery = await delivery(
        daysAgo(DataRetentionPolicies.WEBHOOK_DELIVERIES.defaultDays + 1, now)
      )
      const newDelivery = await delivery(daysAgo(1, now))
      const hour = (at: Date, metric: string) =>
        owner.metricHourly.create({
          data: { storeId: ctx.storeA.id, hour: at, metric, value: 1, count: 1 }
        })
      const oldHour = await hour(
        daysAgo(DataRetentionPolicies.METRICS_HOURLY.defaultDays + 1, now),
        'test.old'
      )
      const newHour = await hour(daysAgo(1, now), 'test.new')

      await cleaner.run(now)

      expect(await owner.webhookDelivery.count({ where: { id: oldDelivery.id } })).toBe(0)
      expect(await owner.webhookDelivery.count({ where: { id: newDelivery.id } })).toBe(1)
      expect(await owner.metricHourly.count({ where: { id: oldHour.id } })).toBe(0)
      expect(await owner.metricHourly.count({ where: { id: newHour.id } })).toBe(1)
    })

    async function merge(over: {
      unmergeUntil: Date
      unmergedAt?: Date
      stillAbsorbed?: boolean
      storeId?: string
      id?: string
    }) {
      const storeId = over.storeId ?? ctx.storeA.id
      const survivor = await createCustomer(owner, { storeId })
      const absorbed = await createCustomer(owner, { storeId })
      if (over.stillAbsorbed ?? true) {
        await owner.customer.update({
          where: { id: absorbed.id },
          data: { mergedIntoId: survivor.id }
        })
      }
      const row = await owner.customerMerge.create({
        data: {
          ...(over.id === undefined ? {} : { id: over.id }),
          storeId,
          survivorId: survivor.id,
          absorbedId: absorbed.id,
          snapshot: {},
          mergedById: ctx.adminA.id,
          unmergeUntil: over.unmergeUntil,
          ...(over.unmergedAt === undefined ? {} : { unmergedAt: over.unmergedAt })
        }
      })
      return { survivor, absorbed, row }
    }

    describe('the secrets of a revoked plugin installation', () => {
      const pluginIds: string[] = []
      const SEALED = unopenableSealed('sealed-secret-of-the-suite')
      afterAll(async () => {
        await owner.pluginInstallation.deleteMany({ where: { pluginId: { in: pluginIds } } })
        await owner.plugin.deleteMany({ where: { id: { in: pluginIds } } })
      })

      async function installation(
        storeId: string,
        over: { status: string; revokedAt: Date | null }
      ): Promise<string> {
        const pluginId = `${prefix}-revoked-${pluginIds.length}`
        pluginIds.push(pluginId)
        await owner.plugin.create({
          data: {
            id: pluginId,
            name: pluginId,
            authorName: 'suite',
            authorEmail: 'suite@example.invalid',
            type: 'channel',
            manifest: {},
            pricingModel: 'free',
            status: PluginStatus.APPROVED
          }
        })
        const row = await owner.pluginInstallation.create({
          data: {
            storeId,
            pluginId,
            scopes: [],
            status: over.status,
            revokedAt: over.revokedAt,
            webhookEndpoint: 'https://plugin.example.invalid/hook',
            webhookSecret: SEALED,
            commandSecret: SEALED,
            commandSecretPrevious: SEALED,
            commandSecretRotatedAt: now,
            installedBy: 'suite'
          }
        })
        return row.id
      }
      const held = async (id: string) => {
        const row = await owner.pluginInstallation.findUniqueOrThrow({ where: { id } })
        return [
          row.webhookEndpoint,
          row.webhookSecret,
          row.commandSecret,
          row.commandSecretPrevious
        ]
      }

      it('clears the endpoint and the sealed secrets of what was revoked past the grace, in every store, and nothing else', async () => {
        const oldA = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(2, now)
        })
        const oldB = await installation(ctx.storeB.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(2, now)
        })
        const young = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: new Date(now.getTime() - 60 * 60 * 1000)
        })
        const live = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.ACTIVE,
          revokedAt: null
        })
        // Installed again after a revocation: its `revoked_at` is old but it is not revoked, and what it holds is the new install's
        const again = await installation(ctx.storeB.id, {
          status: PluginInstallationStatus.PENDING_SETUP,
          revokedAt: daysAgo(5, now)
        })
        // Each column alone is enough to be selected, and a row with nothing left is not counted
        const onlyPrevious = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(2, now)
        })
        await owner.pluginInstallation.update({
          where: { id: onlyPrevious },
          data: { webhookEndpoint: null, webhookSecret: null, commandSecret: null }
        })
        const onlyEndpoint = await installation(ctx.storeB.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(2, now)
        })
        await owner.pluginInstallation.update({
          where: { id: onlyEndpoint },
          data: { webhookSecret: null, commandSecret: null, commandSecretPrevious: null }
        })
        // Revoked with no `revoked_at` (a write that did not record it): it counts from its last change, here set long ago
        const undated = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: null
        })
        await owner.$executeRaw`UPDATE plugin_installations SET updated_at = ${daysAgo(9, now)} WHERE id = ${undated}`

        const report = await cleaner.run(now)

        expect(report.revokedPluginSecrets).toBeGreaterThanOrEqual(5)
        for (const id of [oldA, oldB, onlyPrevious, onlyEndpoint, undated]) {
          expect(await held(id)).toEqual([null, null, null, null])
        }
        for (const id of [young, live, again]) {
          expect((await held(id)).every(value => value !== null)).toBe(true)
        }
        // The row itself stays: it is the history of the installation
        expect(await owner.pluginInstallation.count({ where: { id: oldA } })).toBe(1)
      })

      it('keeps what an installation that is installed again between the read and the write got: the state is in the WHERE of the statement', async () => {
        const id = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(2, now)
        })
        const fresh = unopenableSealed('new-secret-of-the-new-install')
        let run: Promise<unknown> = Promise.resolve()
        // The installation is installed again in a transaction that is still open when the cleanup runs: the cleanup reads the revoked row it
        // sees, its UPDATE waits for the lock of that row, and when it gets it the row is no longer revoked, so it must not touch it
        // eslint-disable-next-line no-restricted-syntax -- the owner client of the suite, not the tenant client of the app
        await owner.$transaction(
          async tx => {
            await tx.pluginInstallation.update({
              where: { id },
              data: {
                status: PluginInstallationStatus.PENDING_SETUP,
                revokedAt: null,
                webhookEndpoint: 'https://new.example.invalid/hook',
                webhookSecret: fresh,
                commandSecret: fresh,
                commandSecretPrevious: null
              }
            })
            run = cleaner.run(now)
            await new Promise(resolve => setTimeout(resolve, 2000))
          },
          { timeout: 30_000 }
        )
        await run

        const row = await owner.pluginInstallation.findUniqueOrThrow({ where: { id } })
        expect(row.status).toBe(PluginInstallationStatus.PENDING_SETUP)
        expect(row.webhookEndpoint).toBe('https://new.example.invalid/hook')
        expect(Buffer.from(row.webhookSecret ?? []).equals(fresh)).toBe(true)
        expect(Buffer.from(row.commandSecret ?? []).equals(fresh)).toBe(true)
      })

      it('does nothing the second time, and leaves the counts as the only trace in the entry of the run', async () => {
        const startedAt = new Date()
        const id = await installation(ctx.storeA.id, {
          status: PluginInstallationStatus.REVOKED,
          revokedAt: daysAgo(3, now)
        })
        const first = await cleaner.run(now)
        const second = await cleaner.run(now)

        expect(first.revokedPluginSecrets).toBeGreaterThanOrEqual(1)
        expect(second.revokedPluginSecrets).toBe(0)
        expect(await held(id)).toEqual([null, null, null, null])
        const entries = await waitForAuditEntries(owner, {
          action: AuditAction.PLATFORM_CLEANUP_RUN,
          timestamp: { gte: startedAt }
        })
        expect(JSON.stringify(entries.map(entry => entry.metadata))).not.toContain('sealed')
        expect(JSON.stringify(entries.map(entry => entry.metadata))).not.toContain('plugin.example')
      })
    })

    it('deletes the customer a merge absorbed once the window to undo it has passed, with the merge row', async () => {
      const past = await merge({ unmergeUntil: daysAgo(1, now) })
      const within = await merge({ unmergeUntil: new Date('2001-07-01T00:00:00Z') })

      const report = await cleaner.run(now)

      expect(report.mergedCustomers).toBeGreaterThanOrEqual(1)
      expect(await owner.customer.count({ where: { id: past.absorbed.id } })).toBe(0)
      expect(await owner.customerMerge.count({ where: { id: past.row.id } })).toBe(0)
      expect(await owner.customer.count({ where: { id: past.survivor.id } })).toBe(1)
      expect(await owner.customer.count({ where: { id: within.absorbed.id } })).toBe(1)
      expect(await owner.customerMerge.count({ where: { id: within.row.id } })).toBe(1)
    })

    it('deletes the idempotency keys of the plugin API that are past their day, and keeps the others', async () => {
      const installation = await ensurePluginInstallation(owner, {
        storeId: ctx.storeA.id,
        pluginId: 'test_channel'
      })
      const row = (key: string, expiresAt: Date) =>
        owner.pluginIdempotencyKey.create({
          data: {
            storeId: ctx.storeA.id,
            installationId: installation.id,
            key: `${prefix}-${key}`,
            requestHash: 'h',
            state: 'completed',
            responseStatus: 201,
            expiresAt
          },
          select: { id: true }
        })
      const expired = await row('expired', daysAgo(1, now))
      const live = await row('live', new Date(now.getTime() + 3_600_000))

      const report = await cleaner.run(now)

      expect(report.pluginIdempotencyKeys).toBeGreaterThanOrEqual(1)
      expect(await owner.pluginIdempotencyKey.count({ where: { id: expired.id } })).toBe(0)
      expect(await owner.pluginIdempotencyKey.count({ where: { id: live.id } })).toBe(1)
    })

    it('deletes only the row of a merge that was undone, and never a live customer', async () => {
      const undone = await merge({
        unmergeUntil: daysAgo(1, now),
        unmergedAt: daysAgo(10, now),
        stillAbsorbed: false
      })
      // Not undone on record, but the customer is live (nothing absorbed it): the guard keeps it
      const live = await merge({ unmergeUntil: daysAgo(1, now), stillAbsorbed: false })

      await cleaner.run(now)

      expect(await owner.customerMerge.count({ where: { id: undone.row.id } })).toBe(0)
      expect(await owner.customer.count({ where: { id: undone.absorbed.id } })).toBe(1)
      expect(await owner.customerMerge.count({ where: { id: live.row.id } })).toBe(0)
      expect(await owner.customer.count({ where: { id: live.absorbed.id } })).toBe(1)
    })

    it('leaves a customer the database will not delete, and goes on with the rest', async () => {
      const blocked = await merge({ unmergeUntil: daysAgo(1, now) })
      // A conversation still points to the absorbed customer: the restrict key refuses
      await createConversationOf(owner, { storeId: ctx.storeA.id }).then(conversation =>
        owner.conversation.update({
          where: { id: conversation.id },
          data: { customerId: blocked.absorbed.id }
        })
      )
      const fine = await merge({ unmergeUntil: daysAgo(1, now) })

      await cleaner.run(now)

      expect(await owner.customer.count({ where: { id: blocked.absorbed.id } })).toBe(1)
      expect(await owner.customerMerge.count({ where: { id: blocked.row.id } })).toBe(1)
      expect(await owner.customer.count({ where: { id: fine.absorbed.id } })).toBe(0)
    })

    // The customer and the entry that says so are one unit (Step 7.3): the entry of the run is written at the end and names no store
    describe('the record of a purged merge', () => {
      const entriesOf = (absorbedId: string) =>
        owner.auditLog.findMany({
          where: { action: AuditAction.CUSTOMER_MERGE_PURGED, resourceId: absorbedId },
          select: { storeId: true, userId: true, resourceType: true, metadata: true }
        })
      const isThere = (id: string) => owner.customer.count({ where: { id } })

      async function refusing<T>(condition: string, work: () => Promise<T>): Promise<T> {
        const name = `refuse_audit_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        try {
          await owner.$executeRawUnsafe(
            `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
          )
          await owner.$executeRawUnsafe(
            `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = '${AuditAction.CUSTOMER_MERGE_PURGED}' AND ${condition}) EXECUTE FUNCTION ${name}()`
          )
          return await work()
        } finally {
          await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`)
          await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
        }
      }
      // What other cases left past its window goes first, so each case sees only its own
      beforeEach(async () => {
        await cleaner.run(now).catch(() => undefined)
      })
      const due = () => merge({ unmergeUntil: daysAgo(1, now) })

      it('records the customer that went, with the store, ids only', async () => {
        const past = await due()

        await cleaner.run(now)

        expect(await entriesOf(past.absorbed.id)).toEqual([
          {
            storeId: ctx.storeA.id,
            userId: null,
            resourceType: 'customer',
            metadata: { mergeId: past.row.id, customerDeleted: true }
          }
        ])
      })

      it('says that no customer was deleted for a merge that was undone', async () => {
        const undone = await merge({
          unmergeUntil: daysAgo(1, now),
          unmergedAt: daysAgo(10, now),
          stillAbsorbed: false
        })

        await cleaner.run(now)

        expect((await entriesOf(undone.absorbed.id)).map(entry => entry.metadata)).toEqual([
          { mergeId: undone.row.id, customerDeleted: false }
        ])
      })

      it('keeps a customer whose entry cannot be written, goes on with the rest, fails the run, and takes it the next one', async () => {
        const refused = await due()
        const fine = await due()

        await refusing(`NEW.resource_id = '${refused.absorbed.id}'`, () =>
          expect(cleaner.run(now)).rejects.toThrow('mergedCustomers')
        )

        expect(await isThere(refused.absorbed.id)).toBe(1)
        expect(await owner.customerMerge.count({ where: { id: refused.row.id } })).toBe(1)
        expect(await isThere(fine.absorbed.id)).toBe(0)
        expect(await entriesOf(fine.absorbed.id)).toHaveLength(1)

        await cleaner.run(now)
        expect(await isThere(refused.absorbed.id)).toBe(0)
        expect(await entriesOf(refused.absorbed.id)).toHaveLength(1)
      })

      // A merge the database refuses to delete (one an earlier case left) says nothing about the audit log and does not start the count again
      it('stops after three refused entries in a row', async () => {
        const merges = [await due(), await due(), await due(), await due(), await due()]
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await refusing('true', () => expect(cleaner.run(now)).rejects.toThrow())
          expect(spy).toHaveBeenCalledTimes(PlatformCleanup.MAX_RECORD_REFUSALS_IN_A_ROW)
        } finally {
          spy.mockRestore()
        }
        for (const past of merges) expect(await isThere(past.absorbed.id)).toBe(1)
      })

      it('counts only refusals in a row: a merge that is recorded between them starts again', async () => {
        const merges = []
        for (let at = 0; at < 8; at += 1) merges.push(await due())
        const turn = `refuse_turn_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await owner.$executeRawUnsafe(`CREATE SEQUENCE ${turn}`)
          await owner.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE ${turn} TO PUBLIC`)
          await refusing(`nextval('${turn}') % 2 = 1`, () =>
            expect(cleaner.run(now)).rejects.toThrow()
          )
          expect(spy).toHaveBeenCalledTimes(merges.length)
        } finally {
          spy.mockRestore()
          await owner.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${turn}`)
        }
      })

      // Whichever store the run enters first, one of the two cases has the refused one ahead of the other
      it.each([0, 1])('purges the other store when the entry of one is refused (%i)', async at => {
        const stores = [ctx.storeA.id, ctx.storeB.id]
        const refused = await merge({ unmergeUntil: daysAgo(1, now), storeId: stores[at] })
        const fine = await merge({ unmergeUntil: daysAgo(1, now), storeId: stores[1 - at] })

        await refusing(`NEW.store_id = '${stores[at] ?? ''}'`, () =>
          expect(cleaner.run(now)).rejects.toThrow()
        )

        expect(await isThere(refused.absorbed.id)).toBe(1)
        expect(await isThere(fine.absorbed.id)).toBe(0)
      })

      it('counts the refusals of the whole run, not of each store', async () => {
        for (const storeId of [ctx.storeA.id, ctx.storeB.id]) {
          await merge({ unmergeUntil: daysAgo(1, now), storeId })
          await merge({ unmergeUntil: daysAgo(1, now), storeId })
        }
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await refusing('true', () => expect(cleaner.run(now)).rejects.toThrow())
          expect(spy).toHaveBeenCalledTimes(PlatformCleanup.MAX_RECORD_REFUSALS_IN_A_ROW)
        } finally {
          spy.mockRestore()
        }
      })

      // The merges of a store are walked by id, so these go in this order: refused, one the database will not delete, and three more
      it('does not start the count again for a merge refused for another reason', async () => {
        const base = Date.now() % 100_000_000
        const ordered = []
        for (let at = 0; at < 5; at += 1) {
          const tail = `${String(base).padStart(11, '0')}${String(at)}`
          ordered.push(
            await merge({
              unmergeUntil: daysAgo(1, now),
              id: `00000000-0000-4000-8000-${tail}`
            })
          )
        }
        const blocked = ordered[1]?.absorbed.id ?? ''
        const conversation = await createConversationOf(owner, { storeId: ctx.storeA.id })
        await owner.conversation.update({
          where: { id: conversation.id },
          data: { customerId: blocked }
        })
        const spy = jest.spyOn(app.get(AuditService), 'logInTransaction')
        try {
          await refusing('true', () => expect(cleaner.run(now)).rejects.toThrow())
          expect(spy).toHaveBeenCalledTimes(PlatformCleanup.MAX_RECORD_REFUSALS_IN_A_ROW)
        } finally {
          spy.mockRestore()
          await owner.conversation.delete({ where: { id: conversation.id } })
        }
      })

      const countedByTheRun = async (since: Date) => {
        const [entry] = await waitForAuditEntries(owner, {
          action: AuditAction.PLATFORM_CLEANUP_RUN,
          timestamp: { gte: since }
        })
        return (entry?.metadata as { counts: Record<string, number> }).counts['mergedCustomers']
      }

      it('counts what was deleted by a category that failed at the end', async () => {
        const refused = await due()
        await due()
        const since = new Date()

        await refusing(`NEW.resource_id = '${refused.absorbed.id}'`, () =>
          expect(cleaner.run(now)).rejects.toThrow()
        )

        expect(await countedByTheRun(since)).toBe(1)
      })

      it('counts what was deleted before the category stopped, after three in a row', async () => {
        for (let at = 0; at < 5; at += 1) await due()
        const turn = `refuse_turn_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        const since = new Date()
        try {
          await owner.$executeRawUnsafe(`CREATE SEQUENCE ${turn}`)
          await owner.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE ${turn} TO PUBLIC`)
          await refusing(`nextval('${turn}') IN (2, 3, 4)`, () =>
            expect(cleaner.run(now)).rejects.toThrow()
          )
        } finally {
          await owner.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${turn}`)
        }

        expect(await countedByTheRun(since)).toBe(1)
      })

      it('records nothing for a merge that is gone by the time of its unit', async () => {
        const past = await due()
        const real = new JobContext(worker)
        let taken = false
        const overtaken = {
          forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
            const result = (await real.forStore(...args)) as T
            const listed =
              Array.isArray(result) &&
              result.some(row => (row as { id: string }).id === past.row.id)
            if (listed && !taken) {
              taken = true
              await owner.customerMerge.delete({ where: { id: past.row.id } })
              await owner.customer.delete({ where: { id: past.absorbed.id } })
            }
            return result
          }
        } as unknown as JobContext

        await new PlatformCleaner(worker, overtaken, logger, app.get(AuditService), false).run(now)

        expect(taken).toBe(true)
        expect(await entriesOf(past.absorbed.id)).toEqual([])
      })

      // A process that is killed runs nothing after the commit that deleted
      it('has the entry as soon as the deletion is committed, even if the process dies right then', async () => {
        const past = await due()
        const real = new JobContext(worker)
        let died: () => void = () => undefined
        const death = new Promise<void>(resolve => (died = resolve))
        const dying = {
          forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
            const result = (await real.forStore(...args)) as T
            if ((await isThere(past.absorbed.id)) !== 0) return result
            died()
            return new Promise<T>(() => undefined)
          }
        } as unknown as JobContext

        void new PlatformCleaner(worker, dying, logger, app.get(AuditService), false).run(now)
        await death

        expect(await entriesOf(past.absorbed.id)).toHaveLength(1)
      })
    })

    it('keeps the audit entry of a merge: the cleanup does not reach audit_logs', async () => {
      const entry = await owner.auditLog.create({
        data: {
          action: AuditAction.CUSTOMER_MERGED,
          storeId: ctx.storeA.id,
          timestamp: daysAgo(40, now)
        }
      })

      await cleaner.run(now)

      expect(await owner.auditLog.count({ where: { id: entry.id } })).toBe(1)
    })
  })

  describe('of the audit log (AuditColdExporter)', () => {
    // Whole months of 2001 and the clock of the call in mid 2001: older than everything the other suites write
    const before = new Date('2001-06-15T00:00:00Z')
    const archived: string[] = []

    const entry = (at: string, action: string) =>
      owner.auditLog.create({ data: { action, storeId: ctx.storeA.id, timestamp: new Date(at) } })
    const linesOf = async (key: string): Promise<{ id: string; action: string }[]> => {
      const body = await storage.stream(key)
      if (body === null) throw new Error('no object')
      const chunks: Buffer[] = []
      for await (const chunk of body) chunks.push(chunk as Buffer)
      return gunzipSync(Buffer.concat(chunks))
        .toString('utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { id: string; action: string })
    }

    afterEach(async () => {
      await owner.auditLog.deleteMany({
        where: { storeId: ctx.storeA.id, timestamp: { lt: before } }
      })
      for (const key of archived.splice(0)) await storage.delete(key).catch(() => undefined)
    })

    it('copies a whole month past the window to the bucket, verifies it, and only then deletes the rows', async () => {
      const marker = `test.cold.${randomUUID().slice(0, 8)}`
      const rows = [
        await entry('2001-03-01T00:00:00Z', marker),
        await entry('2001-03-15T10:00:00Z', marker),
        await entry('2001-03-31T23:59:59Z', marker)
      ]

      const report = await exporter.run(before)

      const march = report.months.find(month => month.year === 2001 && month.month === 3)
      expect(march?.rows).toBe(3)
      const key = StorageKeys.auditArchive(2001, 3)
      archived.push(key)
      expect(march?.key).toBe(key)
      const lines = await linesOf(key)
      expect(lines.map(line => line.id).sort()).toEqual(rows.map(row => row.id).sort())
      expect(await owner.auditLog.count({ where: { id: { in: rows.map(row => row.id) } } })).toBe(0)
      // The purge left its own entry: what, when and the evidence of the export it went with
      const purged = await owner.auditLog.findMany({
        where: {
          action: AuditAction.AUDIT_LOG_PURGED,
          metadata: { path: ['exportKey'], equals: key }
        }
      })
      expect(purged).toHaveLength(1)
      expect(purged[0]?.metadata).toMatchObject({
        rule: AuditColdExport.PURGE_RULE,
        deleted: 3,
        exportRows: 3,
        exportKey: key
      })
      await owner.auditLog.deleteMany({ where: { id: { in: purged.map(entry => entry.id) } } })
    })

    it('leaves a month that is not entirely past the window, and anything newer', async () => {
      const inside = await entry('2001-06-02T00:00:00Z', 'test.cold.inside')
      const recent = await entry(new Date().toISOString(), 'test.cold.recent')

      const report = await exporter.run(before)

      expect(report.months.some(month => month.month === 6 && month.year === 2001)).toBe(false)
      expect(await owner.auditLog.count({ where: { id: inside.id } })).toBe(1)
      expect(await owner.auditLog.count({ where: { id: recent.id } })).toBe(1)
      await owner.auditLog.delete({ where: { id: recent.id } })
    })

    it('does not delete a row when the copy cannot be verified, and does not overwrite an archived month', async () => {
      const first = await entry('2001-04-10T00:00:00Z', 'test.cold.first')
      await exporter.run(before)
      const key1 = StorageKeys.auditArchive(2001, 4)
      archived.push(key1)
      // The delete of that run "did not finish": a row of the month is back, and the object of the month is there
      const again = await owner.auditLog.create({
        data: {
          id: first.id,
          action: 'test.cold.first',
          storeId: ctx.storeA.id,
          timestamp: first.timestamp
        }
      })

      const report = await exporter.run(before)

      const key2 = StorageKeys.auditArchive(2001, 4, 2)
      archived.push(key2)
      expect(report.months.find(month => month.month === 4)?.key).toBe(key2)
      expect((await linesOf(key1)).map(line => line.id)).toEqual([first.id])
      expect((await linesOf(key2)).map(line => line.id)).toEqual([again.id])
      expect(await owner.auditLog.count({ where: { id: again.id } })).toBe(0)
    })

    it('leaves a month to the run that holds its lock: it writes no object and deletes no row', async () => {
      // A month that no other case of this suite uses (1987), so that no other run can have written its object; cleaned up
      // even when an assertion below fails, and proved empty first: an object here before the run would not be the run's
      const lockedKey = StorageKeys.auditArchive(1987, 3)
      await storage.delete(lockedKey).catch(() => undefined)
      archived.push(lockedKey)
      expect(await storage.head(lockedKey)).toBeNull()
      const row = await entry('1987-03-10T00:00:00Z', 'test.cold.locked')
      const key = auditColdExportLockKey(1987, 3)

      const report = await worker.transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS lock`
          return exporter.run(before)
        },
        { timeout: 30_000 }
      )

      expect(report.busy).toEqual({ year: 1987, month: 3 })
      expect(report.months).toEqual([])
      expect(await storage.head(lockedKey)).toBeNull()
      expect(await owner.auditLog.count({ where: { id: row.id } })).toBe(1)
      // Once the other run is over (its lock is gone) the month goes
      const after = await exporter.run(before)
      expect(after.busy).toBeNull()
      expect(after.months.find(month => month.year === 1987 && month.month === 3)?.rows).toBe(1)
    })

    it('exports a month once when two runs meet: one object, every row in it, none lost', async () => {
      const rows = [
        await entry('2001-02-03T00:00:00Z', 'test.cold.twice'),
        await entry('2001-02-20T00:00:00Z', 'test.cold.twice')
      ]

      const reports = await Promise.all([exporter.run(before), exporter.run(before)])

      const key = StorageKeys.auditArchive(2001, 2)
      archived.push(key, StorageKeys.auditArchive(2001, 2, 2))
      expect(
        reports.flatMap(report => report.months).filter(month => month.month === 2)
      ).toHaveLength(1)
      expect(await storage.head(StorageKeys.auditArchive(2001, 2, 2))).toBeNull()
      expect((await linesOf(key)).map(line => line.id).sort()).toEqual(
        rows.map(row => row.id).sort()
      )
      expect(await owner.auditLog.count({ where: { id: { in: rows.map(row => row.id) } } })).toBe(0)
    })

    it('holds a job to the end of the hot window, whatever instant it names', async () => {
      const young = await entry(daysAgo(40).toISOString(), 'test.cold.young')
      const middling = await entry(daysAgo(600).toISOString(), 'test.cold.middling')

      // A hand-added job that says "everything before now"
      const report = await exporter.run(new Date())

      expect(report.months.every(month => month.year <= new Date().getUTCFullYear() - 2)).toBe(true)
      expect(await owner.auditLog.count({ where: { id: young.id } })).toBe(1)
      expect(await owner.auditLog.count({ where: { id: middling.id } })).toBe(1)
      await owner.auditLog.deleteMany({ where: { id: { in: [young.id, middling.id] } } })
    })

    it('is a delete only the function may make: neither role of the application can delete from audit_logs', async () => {
      const row = await entry('2001-02-01T00:00:00Z', 'test.cold.role')

      await expect(
        app.get(PrismaService).client.auditLog.delete({ where: { id: row.id } })
      ).rejects.toThrow()
      await expect(
        worker.client.$executeRaw`DELETE FROM audit_logs WHERE id = ${row.id}`
      ).rejects.toThrow()
      expect(await owner.auditLog.count({ where: { id: row.id } })).toBe(1)
    })

    it('reads the same bytes it wrote: the object is the gzip of one JSON line for each row', async () => {
      const marker = `test.cold.${randomUUID().slice(0, 8)}`
      await entry('2001-01-05T00:00:00Z', marker)
      await exporter.run(before)
      const key = StorageKeys.auditArchive(2001, 1)
      archived.push(key)

      const stored = await storage.head(key)

      expect(stored?.contentType).toBe('application/gzip')
      expect((await linesOf(key))[0]?.action).toBe(marker)
    })
  })

  describe('the hourly scheduler (RetentionScheduler)', () => {
    it('queues the stores whose own clock reads 03:00, once a local day, and no other', async () => {
      await owner.store.update({
        where: { id: ctx.storeA.id },
        data: { timezone: 'America/El_Salvador' }
      })
      await owner.store.update({ where: { id: ctx.storeB.id }, data: { timezone: 'Asia/Tokyo' } })
      const added: { name: string; data: { storeId: string }; opts: { jobId: string } }[] = []
      const queue = {
        addBulk: (jobs: typeof added) => {
          added.push(...jobs)
          return Promise.resolve()
        }
      }
      const scheduler = new RetentionScheduler(
        { withLock: () => Promise.resolve(true) } as never,
        queue as never,
        worker,
        logger
      )

      // 09:00 UTC is 03:00 in El Salvador (UTC-6) and 18:00 in Tokyo
      await scheduler.enqueueDue(new Date('2026-11-14T09:30:00Z'))

      const mine = added.filter(job => [ctx.storeA.id, ctx.storeB.id].includes(job.data.storeId))
      expect(mine.map(job => job.data.storeId)).toEqual([ctx.storeA.id])
      expect(mine[0]?.opts.jobId).toBe(`enforce-retention-${ctx.storeA.id}-2026-11-14`)
    })
  })
})
