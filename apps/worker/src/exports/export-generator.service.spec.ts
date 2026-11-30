import { UnrecoverableError } from 'bullmq'

import { Permissions } from '@platform/core/auth'
import { ErrorCodes } from '@platform/core/errors'
import { ExportDiscardStages } from '@platform/core/exports'
import { ExportStatus, ExportTypes } from '@platform/core/queues'

import { ExportGenerator } from './export-generator.service'
import { ZipIdleTimeoutError } from './media-zip-export.source'

const STORE = '0b8e7a52-6d1f-4a63-8c4e-2f9d3b7a1e55'
const USER = '6f1c2b7e-3c1a-4d57-9a38-0d5f7a6b1c11'
const EXPORT = '9d3b7a1e-55aa-4c63-8c4e-2f9d3b7a1e01'

const conversationsRow = {
  id: EXPORT,
  storeId: STORE,
  requestedBy: USER,
  type: ExportTypes.CONVERSATIONS,
  format: 'csv',
  filters: {
    filter: {},
    viewer: {
      userId: USER,
      held: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_VIEW_ALL]
    }
  },
  status: ExportStatus.PENDING
}

const row = {
  id: EXPORT,
  storeId: STORE,
  requestedBy: USER,
  type: ExportTypes.CUSTOMERS,
  format: 'csv',
  filters: {},
  status: ExportStatus.PENDING
}

// The update that turns the row ready, and the one that fails it for the permission (`expect` matchers are typed any)
const like = (value: object): unknown => expect.objectContaining(value)
const IS_READY = like({ data: like({ status: ExportStatus.READY }) })
const IS_DENIED = like({
  data: like({ status: ExportStatus.FAILED, error: ErrorCodes.PERMISSION_DENIED })
})

function membershipOf(...names: string[]): unknown {
  return { role: { permissions: names.map(name => ({ name })) } }
}

// The generator with every collaborator faked: `reads` are the answers of the membership, one for each time the permissions of the
// requester are read (before the file is written, and again before the row turns ready)
function build(
  reads: unknown[],
  write: () => Promise<{ rowCount: number }>,
  exportRow: unknown = row
) {
  const membership = { findFirst: jest.fn() }
  for (const read of reads) membership.findFirst.mockResolvedValueOnce(read)
  const updateMany = jest.fn().mockResolvedValue({ count: 1 })
  const prisma = {
    client: {
      export: { findFirst: jest.fn().mockResolvedValue(exportRow), updateMany },
      membership,
      message: { count: jest.fn().mockResolvedValue(0) },
      media: { count: jest.fn().mockResolvedValue(0) },
      pluginInstallation: { findFirst: jest.fn() }
    },
    transaction: jest.fn((work: (tx: unknown) => unknown) => Promise.resolve(work({})))
  }
  const storage = { delete: jest.fn().mockResolvedValue(undefined) }
  const audit = { log: jest.fn() }
  const events = { publish: jest.fn() }
  const logger = { setContext: jest.fn(), error: jest.fn(), warn: jest.fn() }
  const jobContext = { forStore: jest.fn((_id: string, work: () => unknown) => work()) }
  const subjectMissing = { inc: jest.fn() }
  const discardFailed = { inc: jest.fn() }
  const generator = new ExportGenerator(
    prisma as never,
    { write: jest.fn(write) } as never,
    { write: jest.fn(write) } as never,
    {} as never,
    storage as never,
    audit as never,
    events as never,
    logger as never,
    jobContext as never,
    subjectMissing as never,
    discardFailed as never
  )
  return { generator, updateMany, storage, audit, events, membership, logger, discardFailed }
}

describe('the permissions of the requester when the file of an export is finished', () => {
  it('turns the row ready when the requester still holds the permissions after the file is written', async () => {
    const t = build(
      [membershipOf(Permissions.CUSTOMERS_EXPORT), membershipOf(Permissions.CUSTOMERS_EXPORT)],
      () => Promise.resolve({ rowCount: 3 })
    )
    await t.generator.generate(STORE, EXPORT, false)
    expect(t.updateMany).toHaveBeenCalledWith(IS_READY)
    expect(t.storage.delete).not.toHaveBeenCalled()
  })

  it('keeps with the file the version of the CSV format it was written in', async () => {
    const t = build(
      [membershipOf(Permissions.CUSTOMERS_EXPORT), membershipOf(Permissions.CUSTOMERS_EXPORT)],
      () => Promise.resolve({ rowCount: 3 })
    )
    await t.generator.generate(STORE, EXPORT, false)
    expect(t.updateMany).toHaveBeenCalledWith(
      like({ data: like({ status: ExportStatus.READY, formatVersion: 1 }) })
    )
  })

  it('does not turn the row ready, and deletes the file, when the permission was revoked while the file was written', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
      Promise.resolve({ rowCount: 3 })
    )
    await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
      UnrecoverableError
    )
    expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
    expect(t.updateMany).toHaveBeenCalledWith(IS_DENIED)
    expect(t.storage.delete).toHaveBeenCalledTimes(1)
    expect(t.audit.log).not.toHaveBeenCalled()
  })

  it('refuses when the second read finds a role without the permission of the kind', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), membershipOf()], () =>
      Promise.resolve({ rowCount: 1 })
    )
    await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
      UnrecoverableError
    )
    expect(t.storage.delete).toHaveBeenCalledTimes(1)
  })

  it('rethrows and deletes the file when the second read cannot be made on the last attempt', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT)], () =>
      Promise.resolve({ rowCount: 1 })
    )
    t.membership.findFirst.mockRejectedValueOnce(new Error('database down'))
    await expect(t.generator.generate(STORE, EXPORT, true)).rejects.toThrow('database down')
    expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
    expect(t.storage.delete).toHaveBeenCalled()
  })

  it('does not put the id of the person in the log of the refusal', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
      Promise.resolve({ rowCount: 1 })
    )
    await t.generator.generate(STORE, EXPORT, false).catch(() => undefined)
    expect(JSON.stringify(t.logger.warn.mock.calls)).not.toContain(USER)
  })

  it('deletes the file, even when it is not the last attempt, when the second read cannot be made', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT)], () =>
      Promise.resolve({ rowCount: 1 })
    )
    t.membership.findFirst.mockRejectedValueOnce(new Error('database down'))
    await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toThrow('database down')
    expect(t.storage.delete).toHaveBeenCalledTimes(1)
    expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
  })

  it('deletes the file before it fails the row, so a row that cannot be settled leaves no file', async () => {
    const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
      Promise.resolve({ rowCount: 1 })
    )
    t.updateMany.mockRejectedValue(new Error('database down'))
    await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toThrow('database down')
    expect(t.storage.delete).toHaveBeenCalledTimes(1)
  })

  it('does not turn a conversations file ready when the requester lost the view of every conversation while it was written', async () => {
    const both = membershipOf(
      Permissions.CONVERSATIONS_VIEW,
      Permissions.CONVERSATIONS_EXPORT,
      Permissions.CONVERSATIONS_VIEW_ALL
    )
    const lessView = membershipOf(Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_EXPORT)
    const t = build([both, lessView], () => Promise.resolve({ rowCount: 1 }), conversationsRow)
    await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
      UnrecoverableError
    )
    expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
    expect(t.storage.delete).toHaveBeenCalledTimes(1)
  })

  it('turns a conversations file ready while the view it was made with is still held', async () => {
    const both = membershipOf(
      Permissions.CONVERSATIONS_VIEW,
      Permissions.CONVERSATIONS_EXPORT,
      Permissions.CONVERSATIONS_VIEW_ALL
    )
    const t = build([both, both], () => Promise.resolve({ rowCount: 1 }), conversationsRow)
    await t.generator.generate(STORE, EXPORT, false)
    expect(t.updateMany).toHaveBeenCalledWith(IS_READY)
  })

  describe('a file that the bucket refuses to delete', () => {
    // The update that leaves the key of the lost file on a row that is not ready
    const KEEPS_KEY = (key: unknown): unknown =>
      like({ where: like({ status: like({ not: ExportStatus.READY }) }), data: { key } })

    it('counts the failure, logs no person, and leaves the key on the row so the sweep deletes the file', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
        Promise.resolve({ rowCount: 1 })
      )
      t.storage.delete.mockRejectedValue(new Error('bucket refused'))
      await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
        UnrecoverableError
      )
      expect(t.discardFailed.inc).toHaveBeenCalledWith({ stage: ExportDiscardStages.WORKER })
      expect(t.updateMany).toHaveBeenCalledWith(KEEPS_KEY(expect.stringContaining(EXPORT)))
      expect(JSON.stringify(t.logger.error.mock.calls)).not.toContain(USER)
      // The row is still failed for the permission
      expect(t.updateMany).toHaveBeenCalledWith(IS_DENIED)
    })

    it('does not touch the row, nor count, when the file is deleted', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
        Promise.resolve({ rowCount: 1 })
      )
      await t.generator.generate(STORE, EXPORT, false).catch(() => undefined)
      expect(t.discardFailed.inc).not.toHaveBeenCalled()
      expect(t.updateMany).not.toHaveBeenCalledWith(KEEPS_KEY(expect.anything()))
    })

    it('deletes the file even when the row cannot be failed on the last attempt', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT)], () =>
        Promise.reject(new Error('the source failed'))
      )
      t.updateMany.mockRejectedValue(new Error('database down'))
      await expect(t.generator.generate(STORE, EXPORT, true)).rejects.toThrow('database down')
      expect(t.storage.delete).toHaveBeenCalledTimes(1)
    })

    it('still settles the export when the key cannot be left on the row either', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT), null], () =>
        Promise.resolve({ rowCount: 1 })
      )
      t.storage.delete.mockRejectedValue(new Error('bucket refused'))
      t.updateMany.mockImplementation((args: { data: { key?: string } }) =>
        args.data.key === undefined
          ? Promise.resolve({ count: 1 })
          : Promise.reject(new Error('database down'))
      )
      await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
        UnrecoverableError
      )
      expect(t.updateMany).toHaveBeenCalledWith(IS_DENIED)
    })
  })

  describe('a ZIP that made no progress', () => {
    const IS_FAILED = like({
      data: like({ status: ExportStatus.FAILED, error: ErrorCodes.EXPORT_FAILED })
    })

    it('fails the export with no key and deletes what was started on the last attempt', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT)], () =>
        Promise.reject(new ZipIdleTimeoutError())
      )
      await expect(t.generator.generate(STORE, EXPORT, true)).rejects.toBeInstanceOf(
        ZipIdleTimeoutError
      )
      expect(t.updateMany).toHaveBeenCalledWith(IS_FAILED)
      expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
      // No key was ever put on the row
      const anyKey: unknown = expect.any(String)
      expect(t.updateMany).not.toHaveBeenCalledWith(like({ data: like({ key: anyKey }) }))
      expect(t.storage.delete).toHaveBeenCalled()
      // The log names the export and the kind of failure, not the key of the bucket
      expect(t.logger.error).toHaveBeenCalledWith(
        { exportId: EXPORT, errorName: ZipIdleTimeoutError.name },
        'an export could not be written'
      )
    })

    it('is tried again before the last attempt', async () => {
      const t = build([membershipOf(Permissions.CUSTOMERS_EXPORT)], () =>
        Promise.reject(new ZipIdleTimeoutError())
      )
      await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
        ZipIdleTimeoutError
      )
      expect(t.updateMany).not.toHaveBeenCalledWith(IS_FAILED)
    })
  })

  describe('the file of a gallery', () => {
    const mediaRow = {
      ...row,
      type: ExportTypes.MEDIA_ZIP,
      format: 'zip',
      filters: {
        customerId: '1f0c2b7e-3c1a-4d57-9a38-0d5f7a6b1c22',
        viewer: {
          userId: USER,
          held: [Permissions.CONVERSATIONS_VIEW, Permissions.CONVERSATIONS_VIEW_ALL]
        }
      }
    }
    const kind = [
      Permissions.CUSTOMERS_VIEW,
      Permissions.MEDIA_VIEW,
      Permissions.MEDIA_DOWNLOAD_ALL
    ]

    it('does not turn ready when the requester lost the view of every conversation that the file was made with', async () => {
      const both = membershipOf(
        ...kind,
        Permissions.CONVERSATIONS_VIEW,
        Permissions.CONVERSATIONS_VIEW_ALL
      )
      const less = membershipOf(...kind, Permissions.CONVERSATIONS_VIEW)
      const t = build([both, less], () => Promise.resolve({ rowCount: 1 }), mediaRow)
      await expect(t.generator.generate(STORE, EXPORT, false)).rejects.toBeInstanceOf(
        UnrecoverableError
      )
      expect(t.updateMany).not.toHaveBeenCalledWith(IS_READY)
      expect(t.updateMany).toHaveBeenCalledWith(IS_DENIED)
      expect(t.storage.delete).toHaveBeenCalledTimes(1)
    })

    it('turns ready while the views it was made with are still held', async () => {
      const both = membershipOf(
        ...kind,
        Permissions.CONVERSATIONS_VIEW,
        Permissions.CONVERSATIONS_VIEW_ALL
      )
      const t = build([both, both], () => Promise.resolve({ rowCount: 1 }), mediaRow)
      await t.generator.generate(STORE, EXPORT, false)
      expect(t.updateMany).toHaveBeenCalledWith(IS_READY)
    })
  })
})
