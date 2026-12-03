import { randomUUID } from 'node:crypto'

import type { INestApplication } from '@nestjs/common'
import type { PinoLogger } from 'nestjs-pino'

import { ApiRoutes } from '@platform/core/api'
import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { ComplianceConfig, ErasedDataCategory, RetentionRun } from '@platform/core/compliance'
import { JobContext, PrismaService } from '@platform/core/database'
import { connectionUrls, type OwnerClient } from '@platform/core/database-testing'
import { AuthorType, DAY_MS, MessageType } from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import { MediaPurpose, StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { ErasedCustomerData } from '../../apps/worker/src/retention/erased-customer-data.service'
import { ErasedCustomerSweep } from '../../apps/worker/src/retention/erased-customer-sweep.service'
import { createConversationOf, createMessage, createOrder } from '../builders'
import { createTestApp } from '../helpers/app'
import { waitForAuditEntries } from '../helpers/audit'
import { seedTestContext, type TestContext } from '../helpers/context'
import { cleanUp, newRunPrefix, ownerClient } from '../helpers/database'
import { api } from '../helpers/http'

const CONFLICT = 409
const PLACEHOLDER = ComplianceConfig.ERASED_CONTENT_PLACEHOLDER
const SAID = 'My address is 5 Calle Poniente and my phone is 7000 1234'

const logger = {
  setContext: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
} as unknown as PinoLogger

// What hangs from an erased customer (Step 7.2-C) against the real database (as the role of the worker) and the real bucket
describe('The data of an erased customer', () => {
  const prefix = newRunPrefix()
  let app: INestApplication
  let owner: OwnerClient
  let ctx: TestContext
  let worker: PrismaService
  let storage: StorageService
  let eraser: ErasedCustomerData
  const keys: string[] = []

  beforeAll(async () => {
    owner = ownerClient()
    app = await createTestApp()
    ctx = await seedTestContext(owner, app, prefix)
    worker = new PrismaService({ databaseUrl: connectionUrls().worker })
    storage = app.get(StorageService)
    eraser = new ErasedCustomerData(
      worker,
      new JobContext(worker),
      storage,
      app.get(AuditService),
      logger
    )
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

  async function fileOf(
    storeId: string,
    messageId: string,
    customerId: string | null,
    over: { orderId?: string } = {}
  ) {
    const mediaId = randomUUID()
    const key = await putObject(StorageKeys.message(storeId, mediaId, 'a.txt'))
    await owner.media.create({
      data: {
        id: mediaId,
        storeId,
        purpose: MediaPurpose.MESSAGE,
        messageId,
        ...(customerId === null ? {} : { customerId }),
        ...(over.orderId === undefined ? {} : { orderId: over.orderId }),
        key,
        filename: 'a.txt',
        contentType: 'text/plain',
        fileSize: 1
      }
    })
    return { mediaId, key }
  }

  // A customer that was erased (as the owner of the database: the erasure itself is tested apart) with a thread, a survey, a notification and
  // two files, and a thread of another customer of the same store that must stay as it is
  async function erasedWithThread(storeId = ctx.storeA.id) {
    const conversation = await createConversationOf(owner, { storeId })
    await owner.customer.update({
      where: { id: conversation.customerId },
      data: { erasedAt: new Date() }
    })
    const inbound = await createMessage(owner, {
      storeId,
      conversationId: conversation.id,
      content: SAID,
      metadata: { quoted: SAID }
    })
    const note = await createMessage(owner, {
      storeId,
      conversationId: conversation.id,
      type: MessageType.INTERNAL_NOTE,
      content: 'She prefers calls'
    })
    const system = await createMessage(owner, {
      storeId,
      conversationId: conversation.id,
      type: MessageType.SYSTEM,
      content: 'Resolved',
      metadata: { event: 'resolved' }
    })
    await owner.message.update({ where: { id: inbound.id }, data: { pendingContent: SAID } })
    await owner.messageRevision.create({
      data: {
        storeId,
        messageId: inbound.id,
        version: 1,
        content: SAID,
        editedByType: 'AGENT'
      }
    })
    await owner.conversation.update({
      where: { id: conversation.id },
      data: { csatScore: 4, csatComment: SAID, snoozeNote: SAID, attentionNote: SAID }
    })
    const member = await owner.membership.findFirstOrThrow({
      where: { storeId },
      select: { userId: true }
    })
    const notification = await owner.notification.create({
      data: {
        userId: member.userId,
        storeId,
        type: 'conversation.assigned',
        severity: 'info',
        messageKey: 'notifications.conversation.assigned',
        params: { customer: 'Maria Quintanilla', other: 'kept' },
        resourceType: 'conversation',
        resourceId: conversation.id
      }
    })
    // A mention in a note points to the message, not to the conversation
    const mention = await owner.notification.create({
      data: {
        userId: member.userId,
        storeId,
        type: 'conversation.mentioned',
        severity: 'info',
        messageKey: 'notifications.conversation.mentioned',
        params: { customer: 'Maria Quintanilla', author: 'An agent' },
        resourceType: 'message',
        resourceId: note.id
      }
    })
    const file = await fileOf(storeId, inbound.id, conversation.customerId)
    const reaction = await fileOf(storeId, note.id, null)

    const bystander = await createConversationOf(owner, { storeId })
    const bystanderMessage = await createMessage(owner, {
      storeId,
      conversationId: bystander.id,
      content: 'a live customer'
    })
    const bystanderFile = await fileOf(storeId, bystanderMessage.id, bystander.customerId)
    return {
      conversation,
      inbound,
      note,
      system,
      notification,
      mention,
      file,
      reaction,
      bystander,
      bystanderMessage,
      bystanderFile
    }
  }

  it('replaces the text of its messages, the text waiting for an edit and its metadata, and leaves the system lines', async () => {
    const t = await erasedWithThread()

    const report = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(report.cleared).toBe(true)
    const inbound = await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })
    expect(inbound).toMatchObject({ content: PLACEHOLDER, pendingContent: null, metadata: null })
    // A note about the person is text about the person
    expect((await owner.message.findUniqueOrThrow({ where: { id: t.note.id } })).content).toBe(
      PLACEHOLDER
    )
    // A system line holds no word of the person: it keeps what it says
    const system = await owner.message.findUniqueOrThrow({ where: { id: t.system.id } })
    expect(system.metadata).toEqual({ event: 'resolved' })
    // The rows stay for the metrics
    expect(await owner.message.count({ where: { conversationId: t.conversation.id } })).toBe(3)
  })

  it('deletes the past versions of an edit and the free text of the conversation, and keeps the score of the survey', async () => {
    const t = await erasedWithThread()

    await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(await owner.messageRevision.count({ where: { messageId: t.inbound.id } })).toBe(0)
    expect(
      await owner.conversation.findUniqueOrThrow({
        where: { id: t.conversation.id },
        select: { csatScore: true, csatComment: true, snoozeNote: true, attentionNote: true }
      })
    ).toEqual({ csatScore: 4, csatComment: null, snoozeNote: null, attentionNote: null })
  })

  it('takes the name out of the notifications about its conversations, and nothing else out of them', async () => {
    const t = await erasedWithThread()

    await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    const notification = await owner.notification.findUniqueOrThrow({
      where: { id: t.notification.id }
    })
    expect(notification.params).toEqual({ customer: PLACEHOLDER, other: 'kept' })
    // The mention of a colleague in a note of the conversation names the customer too
    const mention = await owner.notification.findUniqueOrThrow({ where: { id: t.mention.id } })
    expect(mention.params).toEqual({ customer: PLACEHOLDER, author: 'An agent' })
  })

  it('deletes the files of its messages, the objects and the rows, and no file of another customer', async () => {
    const t = await erasedWithThread()

    const report = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(report.files).toBe(2)
    for (const file of [t.file, t.reaction]) {
      expect(await owner.media.count({ where: { id: file.mediaId } })).toBe(0)
      expect(await storage.head(file.key)).toBeNull()
    }
    expect(await owner.media.count({ where: { id: t.bystanderFile.mediaId } })).toBe(1)
    expect(await storage.head(t.bystanderFile.key)).not.toBeNull()
    expect(
      (await owner.message.findUniqueOrThrow({ where: { id: t.bystanderMessage.id } })).content
    ).toBe('a live customer')
  })

  it('keeps the document of an order, which the books need, and its object', async () => {
    const t = await erasedWithThread()
    const order = await createOrder(owner, { storeId: ctx.storeA.id })
    const document = await fileOf(ctx.storeA.id, t.inbound.id, t.conversation.customerId, {
      orderId: order.id
    })

    await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(await owner.media.count({ where: { id: document.mediaId } })).toBe(1)
    expect(await storage.head(document.key)).not.toBeNull()
  })

  it('marks the customer as cleared, and does nothing the second time', async () => {
    const t = await erasedWithThread()
    await eraser.clear(ctx.storeA.id, t.conversation.customerId)
    const marked = await owner.customer.findUniqueOrThrow({
      where: { id: t.conversation.customerId },
      select: { erasedDataPurgedAt: true }
    })
    expect(marked.erasedDataPurgedAt).not.toBeNull()

    const again = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(again).toMatchObject({ cleared: true, messages: 0, files: 0 })
  })

  it('runs again for a customer already marked, and clears what a write in flight left behind, without a second audit entry', async () => {
    const t = await erasedWithThread()
    await eraser.clear(ctx.storeA.id, t.conversation.customerId)
    // A reply or a file that was in flight at the erasure lands after the first run
    const late = await createMessage(owner, {
      storeId: ctx.storeA.id,
      conversationId: t.conversation.id,
      content: SAID
    })
    const lateFile = await fileOf(ctx.storeA.id, late.id, t.conversation.customerId)

    const again = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(again).toMatchObject({ cleared: true, messages: 1, files: 1 })
    expect((await owner.message.findUniqueOrThrow({ where: { id: late.id } })).content).toBe(
      PLACEHOLDER
    )
    expect(await storage.head(lateFile.key)).toBeNull()
    const entries = await waitForAuditEntries(owner, {
      storeId: ctx.storeA.id,
      resourceId: t.conversation.customerId,
      action: AuditAction.CUSTOMER_ERASED_DATA_CLEARED
    })
    expect(entries).toHaveLength(1)
  })

  it('leaves the summary and the card of an order alone, and clears the text of an order message but keeps its pointer', async () => {
    const t = await erasedWithThread()
    const summary = await createMessage(owner, {
      storeId: ctx.storeA.id,
      conversationId: t.conversation.id,
      type: MessageType.ORDER_SUMMARY,
      content: 'Order T-1',
      metadata: { order: { number: 'T-1' } }
    })
    const orderId = randomUUID()
    // What the order messages write: the text of the template (it carries the name) and the variables it was filled with
    const orderText = await createMessage(owner, {
      storeId: ctx.storeA.id,
      conversationId: t.conversation.id,
      type: MessageType.TEMPLATE,
      content: 'Hello Maria Quintanilla, your order T-1 is on its way',
      metadata: {
        template: { name: 'order_shipped', variables: ['Maria Quintanilla'] },
        orderMessage: { orderId, kind: 'order_summary' }
      }
    })

    const report = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(report.cleared).toBe(true)
    const kept = await owner.message.findUniqueOrThrow({ where: { id: summary.id } })
    expect(kept).toMatchObject({ content: 'Order T-1', metadata: { order: { number: 'T-1' } } })
    const cleared = await owner.message.findUniqueOrThrow({ where: { id: orderText.id } })
    expect(cleared.content).toBe(PLACEHOLDER)
    // The pointer stays, so the thread still draws the line of the order; the variables of the template go
    expect(cleared.metadata).toEqual({ orderMessage: { orderId, kind: 'order_summary' } })
    // And a second run finds nothing more to do in it
    expect(await eraser.clear(ctx.storeA.id, t.conversation.customerId)).toMatchObject({
      messages: 0
    })
  })

  it('finishes what a bucket that failed halfway left, on the next run', async () => {
    const t = await erasedWithThread()
    const real = storage.delete.bind(storage)
    const failing = jest.spyOn(storage, 'delete').mockImplementation(key => {
      if (key === t.file.key) return Promise.reject(new Error('the bucket is down'))
      return real(key)
    })
    try {
      const first = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

      // The row of the file that stays is the one that tells the next run where to go on
      expect(first).toMatchObject({ cleared: false, filesLeft: 1, files: 1 })
      expect(await owner.media.count({ where: { id: t.file.mediaId } })).toBe(1)
      expect(
        (
          await owner.customer.findUniqueOrThrow({
            where: { id: t.conversation.customerId },
            select: { erasedDataPurgedAt: true }
          })
        ).erasedDataPurgedAt
      ).toBeNull()
    } finally {
      failing.mockRestore()
    }

    const second = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(second).toMatchObject({ cleared: true, filesLeft: 0 })
    expect(await owner.media.count({ where: { id: t.file.mediaId } })).toBe(0)
    expect(await storage.head(t.file.key)).toBeNull()
  })

  it('keeps the row of a file with a key outside the store, and does not mark the customer as cleared', async () => {
    const t = await erasedWithThread()
    const foreign = await putObject(StorageKeys.message(ctx.storeB.id, randomUUID(), 'foreign.txt'))
    const mediaId = randomUUID()
    const own = await putObject(StorageKeys.message(ctx.storeA.id, mediaId, 'own.txt'))
    await owner.media.create({
      data: {
        id: mediaId,
        storeId: ctx.storeA.id,
        purpose: MediaPurpose.MESSAGE,
        messageId: t.inbound.id,
        customerId: t.conversation.customerId,
        key: own,
        variants: { thumb: foreign },
        filename: 'own.txt',
        contentType: 'text/plain',
        fileSize: 1
      }
    })

    const report = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    // The object of the store goes, the one outside it is never touched, and the row that names it stays as its only trace
    expect(await storage.head(own)).toBeNull()
    expect(await storage.head(foreign)).not.toBeNull()
    expect(await owner.media.count({ where: { id: mediaId } })).toBe(1)
    expect(report).toMatchObject({ cleared: false, filesLeft: 1 })
  })

  // The mark and its entry are one fact: once the customer is marked no run writes the entry again (Step 7.3). No file here: the cases
  // are about the database
  describe('the record of the clearing', () => {
    async function erasedWithText(): Promise<string> {
      const conversation = await createConversationOf(owner, { storeId: ctx.storeA.id })
      await owner.customer.update({
        where: { id: conversation.customerId },
        data: { erasedAt: new Date() }
      })
      await createMessage(owner, {
        storeId: ctx.storeA.id,
        conversationId: conversation.id,
        content: SAID
      })
      return conversation.customerId
    }
    const markOf = async (id: string) =>
      (await owner.customer.findUniqueOrThrow({ where: { id } })).erasedDataPurgedAt
    const entriesOf = (id: string) =>
      owner.auditLog.findMany({
        where: { action: AuditAction.CUSTOMER_ERASED_DATA_CLEARED, resourceId: id },
        select: { storeId: true, userId: true, resourceType: true, metadata: true }
      })

    it('does not mark a customer whose entry cannot be written, and marks and records it once it can', async () => {
      const customerId = await erasedWithText()
      const name = `refuse_audit_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      try {
        await owner.$executeRawUnsafe(
          `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
        )
        await owner.$executeRawUnsafe(
          `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.resource_id = '${customerId}' AND NEW.action = '${AuditAction.CUSTOMER_ERASED_DATA_CLEARED}') EXECUTE FUNCTION ${name}()`
        )

        await expect(eraser.clear(ctx.storeA.id, customerId)).rejects.toThrow()

        expect(await markOf(customerId)).toBeNull()
        expect(await entriesOf(customerId)).toEqual([])
      } finally {
        await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`)
        await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
      }

      expect(await eraser.clear(ctx.storeA.id, customerId)).toMatchObject({ cleared: true })
      expect(await markOf(customerId)).not.toBeNull()
      expect(await entriesOf(customerId)).toEqual([
        {
          storeId: ctx.storeA.id,
          userId: null,
          resourceType: 'customer',
          // The text went in the run that could not record: the counts are the ones of the run that did
          metadata: {
            messages: 0,
            revisions: 0,
            conversationNotes: 0,
            notifications: 0,
            files: 0
          }
        }
      ])
    })

    // A process that is killed runs nothing after the commit that marked the customer
    it('has the entry as soon as the mark is committed, even if the process dies right then', async () => {
      const customerId = await erasedWithText()
      const real = new JobContext(worker)
      let died: () => void = () => undefined
      const death = new Promise<void>(resolve => (died = resolve))
      const dying = {
        forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
          const result = (await real.forStore(...args)) as T
          if ((await markOf(customerId)) === null) return result
          died()
          return new Promise<T>(() => undefined)
        }
      } as unknown as JobContext

      void new ErasedCustomerData(worker, dying, storage, app.get(AuditService), logger).clear(
        ctx.storeA.id,
        customerId
      )
      await death

      expect((await entriesOf(customerId)).map(entry => entry.metadata)).toEqual([
        { messages: 1, revisions: 0, conversationNotes: 0, notifications: 0, files: 0 }
      ])
      await eraser.clear(ctx.storeA.id, customerId)
      expect(await entriesOf(customerId)).toHaveLength(1)
    })

    async function refusing<T>(condition: string, work: () => Promise<T>): Promise<T> {
      const name = `refuse_audit_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      try {
        await owner.$executeRawUnsafe(
          `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`
        )
        await owner.$executeRawUnsafe(
          `CREATE TRIGGER ${name} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${name}()`
        )
        return await work()
      } finally {
        await owner.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`)
        await owner.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`)
      }
    }
    const batchesOf = async (id: string) =>
      (
        await owner.auditLog.findMany({
          where: { action: AuditAction.CUSTOMER_ERASED_DATA_BATCH_CLEARED, resourceId: id },
          select: { metadata: true }
        })
      ).map(entry => entry.metadata)
    const textsOf = async (id: string) =>
      (
        await owner.message.findMany({
          where: { conversation: { customerId: id } },
          select: { content: true }
        })
      ).map(message => message.content)
    const noteOn = (id: string) =>
      owner.conversation.updateMany({ where: { customerId: id }, data: { csatComment: SAID } })

    it('keeps a batch whose entry cannot be written, clears the other categories, and does it the next run', async () => {
      const customerId = await erasedWithText()
      await noteOn(customerId)

      await refusing(
        `NEW.resource_id = '${customerId}' AND NEW.metadata ->> 'category' = '${ErasedDataCategory.MESSAGES}'`,
        () => expect(eraser.clear(ctx.storeA.id, customerId)).rejects.toThrow()
      )

      expect(await textsOf(customerId)).toEqual([SAID])
      expect(await batchesOf(customerId)).toEqual([
        { category: ErasedDataCategory.CONVERSATION_NOTES, count: 1 }
      ])
      expect(await markOf(customerId)).toBeNull()

      await eraser.clear(ctx.storeA.id, customerId)
      expect(await textsOf(customerId)).toEqual([PLACEHOLDER])
      expect(await batchesOf(customerId)).toContainEqual({
        category: ErasedDataCategory.MESSAGES,
        count: 1
      })
    })

    it('has the entry of a batch as soon as the batch is committed, even if the process dies right then', async () => {
      const customerId = await erasedWithText()
      const real = new JobContext(worker)
      let died: () => void = () => undefined
      const death = new Promise<void>(resolve => (died = resolve))
      const dying = {
        forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
          const result = (await real.forStore(...args)) as T
          if ((await textsOf(customerId))[0] !== PLACEHOLDER) return result
          died()
          return new Promise<T>(() => undefined)
        }
      } as unknown as JobContext

      void new ErasedCustomerData(worker, dying, storage, app.get(AuditService), logger).clear(
        ctx.storeA.id,
        customerId
      )
      await death

      expect(await batchesOf(customerId)).toEqual([
        { category: ErasedDataCategory.MESSAGES, count: 1 }
      ])
      expect(await markOf(customerId)).toBeNull()
    })

    it('keeps the row of a file whose entry cannot be written, and records it when the row goes', async () => {
      const customerId = await erasedWithText()
      const mediaId = randomUUID()
      const row = (id: string, key: string) =>
        owner.media.create({
          data: {
            id,
            storeId: ctx.storeA.id,
            purpose: MediaPurpose.MESSAGE,
            customerId,
            key,
            filename: 'maria.txt',
            contentType: 'text/plain',
            fileSize: 1
          }
        })
      await row(mediaId, StorageKeys.message(ctx.storeA.id, mediaId, 'a.txt'))
      // A key outside the store is never deleted: its row stays, with the name of the file taken out once
      const stuck = randomUUID()
      await row(stuck, StorageKeys.message(ctx.storeB.id, stuck, 'a.txt'))
      const bucket = { delete: () => Promise.resolve() } as unknown as StorageService
      const run = () =>
        new ErasedCustomerData(
          worker,
          new JobContext(worker),
          bucket,
          app.get(AuditService),
          logger
        ).clear(ctx.storeA.id, customerId)

      await refusing(
        `NEW.resource_id = '${customerId}' AND NEW.metadata ->> 'category' = '${ErasedDataCategory.FILES}'`,
        () => expect(run()).rejects.toThrow()
      )
      expect(await owner.media.count({ where: { id: { in: [mediaId, stuck] } } })).toBe(2)

      await run()
      await run()

      expect(await owner.media.count({ where: { id: mediaId } })).toBe(0)
      expect(
        (await batchesOf(customerId)).filter(m =>
          JSON.stringify(m).includes(ErasedDataCategory.FILES)
        )
      ).toEqual([{ category: ErasedDataCategory.FILES, count: 1, redacted: 1 }])
    })

    it('goes on to the next customer when one cannot be recorded, says it failed, and takes it again the next time', async () => {
      const refused = await erasedWithText()
      const other = await erasedWithText()
      const sweep = new ErasedCustomerSweep(
        worker,
        new JobContext(worker),
        eraser,
        logger,
        app.get(AuditService)
      )

      const report = await refusing(`NEW.resource_id = '${refused}'`, () => sweep.run())

      expect(report.failed).toBeGreaterThanOrEqual(1)
      expect(await markOf(refused)).toBeNull()
      expect(await textsOf(refused)).toEqual([SAID])
      expect(await markOf(other)).not.toBeNull()

      await sweep.run()
      expect(await markOf(refused)).not.toBeNull()
    })

    // The sweep takes a marked customer only while its mark is recent: a write that landed late and cannot be cleared must stay in reach
    it('keeps a marked customer in reach of the sweep while a later write cannot be cleared', async () => {
      const customerId = await erasedWithText()
      await eraser.clear(ctx.storeA.id, customerId)
      // Almost out of the window
      const old = new Date(
        Date.now() - (ComplianceConfig.ERASED_DATA_RECHECK_DAYS * DAY_MS - 60_000)
      )
      await owner.customer.update({ where: { id: customerId }, data: { erasedDataPurgedAt: old } })
      // A run with nothing left to do does not keep it there
      await eraser.clear(ctx.storeA.id, customerId)
      expect(await markOf(customerId)).toEqual(old)

      await noteOn(customerId)
      await refusing(`NEW.resource_id = '${customerId}'`, () =>
        expect(eraser.clear(ctx.storeA.id, customerId)).rejects.toThrow()
      )

      expect((await markOf(customerId))?.getTime()).toBeGreaterThan(Date.now() - 60_000)
      await eraser.clear(ctx.storeA.id, customerId)
      expect(
        await owner.conversation.count({ where: { customerId, csatComment: { not: null } } })
      ).toBe(0)
    })

    // A marked customer almost out of the window of the sweep, to see what moves the mark
    async function markedLongAgo(): Promise<{ customerId: string; old: Date }> {
      const customerId = await erasedWithText()
      await eraser.clear(ctx.storeA.id, customerId)
      const old = new Date(
        Date.now() - (ComplianceConfig.ERASED_DATA_RECHECK_DAYS * DAY_MS - 60_000)
      )
      await owner.customer.update({ where: { id: customerId }, data: { erasedDataPurgedAt: old } })
      return { customerId, old }
    }
    const fileRow = async (customerId: string, keyStoreId: string) => {
      const id = randomUUID()
      await owner.media.create({
        data: {
          id,
          storeId: ctx.storeA.id,
          purpose: MediaPurpose.MESSAGE,
          customerId,
          key: StorageKeys.message(keyStoreId, id, 'a.txt'),
          filename: 'maria.txt',
          contentType: 'text/plain',
          fileSize: 1
        }
      })
    }
    const movedJustNow = async (customerId: string) => (await markOf(customerId))?.getTime() ?? 0

    it('keeps a marked customer in reach when the bucket keeps a later file', async () => {
      const { customerId } = await markedLongAgo()
      await fileRow(customerId, ctx.storeA.id)
      const bucket = {
        delete: () => Promise.reject(new Error('bucket down'))
      } as unknown as StorageService

      const report = await new ErasedCustomerData(
        worker,
        new JobContext(worker),
        bucket,
        app.get(AuditService),
        logger
      ).clear(ctx.storeA.id, customerId)

      expect(report).toMatchObject({ filesLeft: 1, cleared: false })
      expect(await movedJustNow(customerId)).toBeGreaterThan(Date.now() - 60_000)
    })

    it('keeps a marked customer in reach when the time budget cuts its run', async () => {
      const { customerId } = await markedLongAgo()
      await noteOn(customerId)

      const report = await eraser.clear(ctx.storeA.id, customerId, Date.now() - 1)

      expect(report).toMatchObject({ unfinished: true, cleared: false })
      expect(await movedJustNow(customerId)).toBeGreaterThan(Date.now() - 60_000)
    })

    it('records a file name taken out of a row that stays, with no row deleted', async () => {
      const customerId = await erasedWithText()
      // A key outside the store is never deleted
      await fileRow(customerId, ctx.storeB.id)

      await eraser.clear(ctx.storeA.id, customerId)

      expect(await batchesOf(customerId)).toContainEqual({
        category: ErasedDataCategory.FILES,
        count: 0,
        redacted: 1
      })
    })

    // A caption written late on a row that stays and whose name is already gone: it must be taken out too
    it('takes a later caption out of a kept row whose name is already gone', async () => {
      const customerId = await erasedWithText()
      await fileRow(customerId, ctx.storeB.id)
      await eraser.clear(ctx.storeA.id, customerId)
      await owner.media.updateMany({ where: { customerId }, data: { caption: SAID } })

      await eraser.clear(ctx.storeA.id, customerId)

      expect(
        await owner.media.findFirstOrThrow({
          where: { customerId },
          select: { filename: true, caption: true }
        })
      ).toEqual({ filename: PLACEHOLDER, caption: null })
    })

    it.each([1, 2])(
      'keeps a marked customer in reach when step %i before the categories fails',
      async failing => {
        const { customerId } = await markedLongAgo()
        const real = new JobContext(worker)
        let calls = 0
        const failingFirst = {
          forStore: <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
            calls += 1
            return calls === failing
              ? Promise.reject(new Error('the database is gone for a moment'))
              : (real.forStore(...args) as Promise<T>)
          }
        } as unknown as JobContext

        await expect(
          new ErasedCustomerData(
            worker,
            failingFirst,
            storage,
            app.get(AuditService),
            logger
          ).clear(ctx.storeA.id, customerId)
        ).rejects.toThrow('gone for a moment')

        expect(await movedJustNow(customerId)).toBeGreaterThan(Date.now() - 60_000)
      }
    )

    // Moving the mark of a customer never marked would call it cleared: the sweep would drop it with nothing cleared and no entry
    it.each([1, 2])(
      'never marks an unmarked customer when step %i before the categories fails',
      async failing => {
        const customerId = await erasedWithText()
        const real = new JobContext(worker)
        let calls = 0
        const failingOnce = {
          forStore: <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
            calls += 1
            return calls === failing
              ? Promise.reject(new Error('the database is gone for a moment'))
              : (real.forStore(...args) as Promise<T>)
          }
        } as unknown as JobContext

        await expect(
          new ErasedCustomerData(worker, failingOnce, storage, app.get(AuditService), logger).clear(
            ctx.storeA.id,
            customerId
          )
        ).rejects.toThrow('gone for a moment')

        expect(await markOf(customerId)).toBeNull()
      }
    )

    it('throws the failure of the run, not the one of moving the mark after it', async () => {
      let calls = 0
      const down = {
        forStore: () => {
          calls += 1
          return Promise.reject(new Error(calls === 1 ? 'the first failure' : 'the second one'))
        }
      } as unknown as JobContext

      await expect(
        new ErasedCustomerData(worker, down, storage, app.get(AuditService), logger).clear(
          ctx.storeA.id,
          randomUUID()
        )
      ).rejects.toThrow('the first failure')
      expect(calls).toBe(2)
    })

    it('records the clearing once when two runs of one customer meet', async () => {
      const customerId = await erasedWithText()
      const real = new JobContext(worker)
      // Both read the customer as not marked before either marks it
      let arrived = 0
      let open: () => void = () => undefined
      const both = new Promise<void>(resolve => (open = resolve))
      const meeting = {
        forStore: async <T>(...args: Parameters<JobContext['forStore']>): Promise<T> => {
          const result = (await real.forStore(...args)) as T
          if (arrived < 2) {
            arrived += 1
            if (arrived === 2) open()
            await both
          }
          return result
        }
      } as unknown as JobContext
      const run = () =>
        new ErasedCustomerData(worker, meeting, storage, app.get(AuditService), logger).clear(
          ctx.storeA.id,
          customerId
        )

      await Promise.all([run(), run()])
      await app.get(AuditService).onModuleDestroy()

      expect(await entriesOf(customerId)).toHaveLength(1)
    })
  })

  it('says it skipped a customer who is gone or was not erased, and touches nothing', async () => {
    const missing = await eraser.clear(ctx.storeA.id, randomUUID())
    expect(missing).toMatchObject({ skipped: true, cleared: false })
  })

  it('refuses a customer who was not erased, and touches nothing of theirs', async () => {
    const live = await createConversationOf(owner, { storeId: ctx.storeA.id })
    const message = await createMessage(owner, {
      storeId: ctx.storeA.id,
      conversationId: live.id,
      content: SAID
    })
    await owner.conversation.update({ where: { id: live.id }, data: { csatComment: SAID } })

    const report = await eraser.clear(ctx.storeA.id, live.customerId)

    expect(report).toMatchObject({ cleared: false, messages: 0 })
    expect((await owner.message.findUniqueOrThrow({ where: { id: message.id } })).content).toBe(
      SAID
    )
    expect(
      (await owner.conversation.findUniqueOrThrow({ where: { id: live.id } })).csatComment
    ).toBe(SAID)
  })

  it('does not reach a customer of another store, even when the id is right', async () => {
    const t = await erasedWithThread(ctx.storeB.id)

    const report = await eraser.clear(ctx.storeA.id, t.conversation.customerId)

    expect(report.cleared).toBe(false)
    expect((await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })).content).toBe(
      SAID
    )
    expect(await owner.media.count({ where: { id: t.file.mediaId } })).toBe(1)
  })

  describe('with the time budget of the sweep', () => {
    it('starts no batch once the budget is over, touches nothing, says it is unfinished and not failed, and a later run finishes it', async () => {
      const t = await erasedWithThread()
      const customerId = t.conversation.customerId

      const stopped = await eraser.clear(ctx.storeA.id, customerId, Date.now() - 1)

      expect(stopped).toMatchObject({ cleared: false, unfinished: true, skipped: false })
      expect((await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })).content).toBe(
        SAID
      )
      expect(await owner.media.count({ where: { id: t.file.mediaId } })).toBe(1)
      const marks = await owner.customer.findUniqueOrThrow({
        where: { id: customerId },
        select: { erasedDataPurgedAt: true, erasedDataAttemptedAt: true }
      })
      // Tried (so the sweep rotates to the others) and not marked as cleared
      expect(marks.erasedDataAttemptedAt).not.toBeNull()
      expect(marks.erasedDataPurgedAt).toBeNull()

      const finished = await eraser.clear(ctx.storeA.id, customerId, Date.now() + 120_000)

      expect(finished).toMatchObject({ cleared: true, unfinished: false })
      expect((await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })).content).toBe(
        PLACEHOLDER
      )
    })

    it('clears a thread of more than one batch in one run, which the cap of a job would not', async () => {
      const t = await erasedWithThread()
      const rows = Array.from({ length: 1200 }, () => ({
        storeId: ctx.storeA.id,
        conversationId: t.conversation.id,
        type: MessageType.TEXT,
        content: SAID,
        authorType: AuthorType.CUSTOMER
      }))
      await owner.message.createMany({ data: rows })

      // The cap of a job lowered to two batches, so that this thread is past it: the job path stops there and the budgeted run goes on
      const cap = RetentionRun as { MAX_BATCHES: number }
      const original = cap.MAX_BATCHES
      cap.MAX_BATCHES = 2
      try {
        const job = await eraser.clear(ctx.storeA.id, t.conversation.customerId)
        expect(job).toMatchObject({ cleared: false, unfinished: true })
        expect(job.messages).toBe(1000)
      } finally {
        cap.MAX_BATCHES = original
      }
      const report = await eraser.clear(
        ctx.storeA.id,
        t.conversation.customerId,
        Date.now() + 120_000
      )

      expect(report).toMatchObject({ cleared: true, unfinished: false })
      expect(report.messages).toBeGreaterThanOrEqual(200)
      expect(
        await owner.message.count({
          where: { conversationId: t.conversation.id, content: SAID }
        })
      ).toBe(0)
    })

    it('does not reach the customers of the same store that are not erased, in any batch', async () => {
      const t = await erasedWithThread()

      await eraser.clear(ctx.storeA.id, t.conversation.customerId, Date.now() + 120_000)

      expect(
        (await owner.message.findUniqueOrThrow({ where: { id: t.bystanderMessage.id } })).content
      ).toBe('a live customer')
      expect(await owner.media.count({ where: { id: t.bystanderFile.mediaId } })).toBe(1)
    })
  })

  describe('the daily sweep', () => {
    it('finds an erased customer that was not cleared, and clears it', async () => {
      const startedAt = new Date()
      const t = await erasedWithThread()
      const sweep = new ErasedCustomerSweep(
        worker,
        new JobContext(worker),
        eraser,
        logger,
        app.get(AuditService)
      )

      const report = await sweep.run()

      expect(report.cleared).toBeGreaterThanOrEqual(1)
      expect((await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })).content).toBe(
        PLACEHOLDER
      )
      expect(await owner.media.count({ where: { id: t.file.mediaId } })).toBe(0)

      // One entry for the run: no store, counts only, never the customer
      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.ERASED_CUSTOMER_SWEEP_RUN,
        timestamp: { gte: startedAt }
      })
      const entry = entries.find(
        candidate =>
          (candidate.metadata as { counts?: { cleared?: number } } | null)?.counts?.cleared ===
          report.cleared
      )
      expect(entry).toMatchObject({ userId: null, storeId: null, organizationId: null })
      const customerId = t.conversation.customerId
      expect(customerId).toBeTruthy()
      expect(JSON.stringify(entry?.metadata)).not.toContain(customerId)
    })

    it('goes on with the other stores when one cannot be entered, says so in its entry, and fails the run at the end', async () => {
      const startedAt = new Date()
      const inA = await erasedWithThread(ctx.storeA.id)
      const inB = await erasedWithThread(ctx.storeB.id)
      const jobContext = new JobContext(worker)
      const forStore = jobContext.forStore.bind(jobContext)
      const spy = jest
        .spyOn(jobContext, 'forStore')
        .mockImplementation((storeId, work) =>
          storeId === ctx.storeA.id
            ? Promise.reject(new Error('the store cannot be entered'))
            : forStore(storeId, work)
        )
      const sweep = new ErasedCustomerSweep(
        worker,
        jobContext,
        new ErasedCustomerData(worker, jobContext, storage, app.get(AuditService), logger),
        logger,
        app.get(AuditService)
      )

      try {
        await expect(sweep.run()).rejects.toThrow('could not enter')
      } finally {
        spy.mockRestore()
      }

      // The store that could be entered was swept; the one that could not is untouched and waits
      expect(
        (await owner.message.findUniqueOrThrow({ where: { id: inB.inbound.id } })).content
      ).toBe(PLACEHOLDER)
      expect(
        (await owner.message.findUniqueOrThrow({ where: { id: inA.inbound.id } })).content
      ).toBe(SAID)
      const entries = await waitForAuditEntries(owner, {
        action: AuditAction.ERASED_CUSTOMER_SWEEP_RUN,
        timestamp: { gte: startedAt }
      })
      expect(
        entries.some(entry =>
          (entry.metadata as { failed?: string[] } | null)?.failed?.includes('stores')
        )
      ).toBe(true)
    })

    it('starts no store and no customer after its time budget, and is no failure', async () => {
      const t = await erasedWithThread()
      const sweep = new ErasedCustomerSweep(
        worker,
        new JobContext(worker),
        eraser,
        logger,
        app.get(AuditService)
      )

      const report = await sweep.run(Date.now() - 1)

      expect(report).toMatchObject({ customers: 0, cleared: 0, failed: 0 })
      expect((await owner.message.findUniqueOrThrow({ where: { id: t.inbound.id } })).content).toBe(
        SAID
      )
    })

    it('counts a customer that the time budget stopped as unfinished, never as failed', async () => {
      const t = await erasedWithThread()
      const clear = jest.fn(() =>
        Promise.resolve({ cleared: false, skipped: false, unfinished: true })
      )
      const stopped = { clear } as unknown as ErasedCustomerData
      const sweep = new ErasedCustomerSweep(
        worker,
        new JobContext(worker),
        stopped,
        logger,
        app.get(AuditService)
      )

      const report = await sweep.run(Date.now() + 120_000)

      expect(clear).toHaveBeenCalledWith(
        ctx.storeA.id,
        t.conversation.customerId,
        expect.any(Number)
      )
      expect(report.unfinished).toBeGreaterThanOrEqual(1)
      expect(report.failed).toBe(0)
    })
  })

  describe('a conversation of an erased customer', () => {
    it('refuses to react, to edit, to delete and to send again a message of the thread', async () => {
      const t = await erasedWithThread()
      const asAdmin = () => api(app, ctx.adminA, ctx.storeA)

      const react = await asAdmin()
        .put(ApiRoutes.messages.reaction(t.inbound.id))
        .send({ emoji: '👍' })
      const edit = await asAdmin()
        .patch(ApiRoutes.messages.byId(t.note.id))
        .send({ content: 'new words', version: 1 })
      const remove = await asAdmin().delete(ApiRoutes.messages.byId(t.note.id))
      const resend = await asAdmin().post(ApiRoutes.messages.resend(t.inbound.id)).send({})

      for (const response of [react, edit, remove, resend]) {
        expect(response.status).toBe(CONFLICT)
        expect((response.body as { error: { code: string } }).error.code).toBe(
          ErrorCodes.CUSTOMER_ERASED
        )
      }
    })

    it('is snoozed with no note, and refuses a note, which would be free text about the person', async () => {
      const t = await erasedWithThread()
      const until = new Date(Date.now() + 3_600_000).toISOString()

      const withNote = await api(app, ctx.adminA, ctx.storeA)
        .post(ApiRoutes.conversations.snooze(t.conversation.id))
        .send({ until, note: 'call Maria at 7000 1234' })
      const without = await api(app, ctx.adminA, ctx.storeA)
        .post(ApiRoutes.conversations.snooze(t.conversation.id))
        .send({ until })

      expect(withNote.status).toBe(CONFLICT)
      expect(without.status).toBe(200)
    })

    it('shows the messaging window as closed with no template to offer', async () => {
      const t = await erasedWithThread()

      const response = await api(app, ctx.adminA, ctx.storeA).get(
        ApiRoutes.conversations.messagingWindow(t.conversation.id)
      )

      expect(response.status).toBe(200)
      expect(response.body).toMatchObject({ open: false, requiresTemplate: false })
    })

    it('refuses a reply with its own code, and writes nothing', async () => {
      const t = await erasedWithThread()
      const before = await owner.message.count({ where: { conversationId: t.conversation.id } })

      const response = await api(app, ctx.adminA, ctx.storeA).post(ApiRoutes.messages.create).send({
        conversationId: t.conversation.id,
        type: MessageType.TEXT,
        content: 'hello again',
        idempotencyKey: randomUUID()
      })

      expect(response.status).toBe(CONFLICT)
      expect((response.body as { error: { code: string } }).error.code).toBe(
        ErrorCodes.CUSTOMER_ERASED
      )
      expect(await owner.message.count({ where: { conversationId: t.conversation.id } })).toBe(
        before
      )
    })

    it('refuses an internal note too: a note would put words about the person back', async () => {
      const t = await erasedWithThread()

      const response = await api(app, ctx.adminA, ctx.storeA).post(ApiRoutes.messages.create).send({
        conversationId: t.conversation.id,
        type: MessageType.INTERNAL_NOTE,
        content: 'she called',
        idempotencyKey: randomUUID()
      })

      expect(response.status).toBe(CONFLICT)
    })
  })
})
