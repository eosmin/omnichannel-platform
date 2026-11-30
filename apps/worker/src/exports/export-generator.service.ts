// rls-context: every database access of this file runs inside a JobContext (forStore) opened around that one call; the file is written to the bucket outside of it
import { Injectable } from '@nestjs/common'
import type { Counter } from '@prometheus-io/client'
import { UnrecoverableError } from 'bullmq'
import { PinoLogger } from 'nestjs-pino'

import {
  type AnalyticsFileFormat,
  analyticsExportFiltersSchema,
  ReportFormatExtensions
} from '@platform/core/analytics'
import { AuditService } from '@platform/core/audit-module'
import { type Permission } from '@platform/core/auth'
import { JobContext, PrismaService } from '@platform/core/database'
import { ErrorCodes, errorName, PlatformException } from '@platform/core/errors'
import { DomainEvents } from '@platform/core/event-bus'
import { Events } from '@platform/core/events'
import {
  CsvFormatOfExportType,
  currentCsvFormatVersion,
  ExportDiscardStages,
  ExportFileExtensions,
  ExportTypePermissions
} from '@platform/core/exports'
import {
  auditLogExportFiltersSchema,
  conversationsExportFiltersSchema,
  customersExportFiltersSchema,
  mediaZipFiltersSchema,
  ordersExportFiltersSchema
} from '@platform/core/messaging'
import { MetricNames } from '@platform/core/metrics'
import { InjectMetric } from '@platform/core/metrics-module'
import {
  ExportAuditActions,
  ExportFormats,
  ExportStatus,
  type ExportType,
  ExportTypes,
  JobNames
} from '@platform/core/queues'
import { StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { AnalyticsExportWriter } from './analytics/analytics-export.writer'
import { auditLogExportSource } from './audit-log-export.source'
import { conversationsExportSource } from './conversations-export.source'
import { CsvExportWriter } from './csv-export-writer'
import { customersExportSource } from './customers-export.source'
import { ExportProgress } from './export-progress'
import { auditActorOfRequester, auditViaOfRequester } from './export-requester'
import {
  accessOfRequester,
  currentPermissionsOfRequester,
  fileStillCovered,
  narrowedViewer
} from './export-requester-access'
import { publishExportSettled } from './export-settled'
import { mediaZipSource, ZipEmptyError, ZipTooLargeError } from './media-zip-export.source'
import { ordersExportSource } from './orders-export.source'
import { ZipExportWriter } from './zip-export-writer'

// The requester lost a permission while the file was written: the row is failed and the file gone, and trying again finds the same
class PermissionLostError extends UnrecoverableError {
  constructor() {
    super('the requester of the export lost its permissions while it was written')
  }
}

type ExportRow = NonNullable<Awaited<ReturnType<PrismaService['client']['export']['findUnique']>>>

// How a kind of export is written: the extension of its file and the call that writes it at a key
interface ExportPlan {
  extension: string
  // What the file will hold, counted before it is written
  count: () => Promise<number>
  write: (key: string, onProgress: (done: number) => void) => Promise<{ rowCount: number }>
  // The permissions the file is made with: those of its kind, and the view it was narrowed to. Checked again before the row turns ready.
  used: readonly Permission[]
}

// Makes the file of an export row (TDD_07 §7). The row is the whole job: the kind, the filters and who
// asked are read from it, never from the job, which only names it.
@Injectable()
export class ExportGenerator {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: CsvExportWriter,
    private readonly zipWriter: ZipExportWriter,
    private readonly analyticsWriter: AnalyticsExportWriter,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly events: DomainEvents,
    private readonly logger: PinoLogger,
    private readonly jobContext: JobContext,
    @InjectMetric(MetricNames.WORKER_JOB_SUBJECT_MISSING)
    private readonly subjectMissing: Counter<string>,
    @InjectMetric(MetricNames.EXPORT_FILE_DISCARD_FAILED)
    private readonly discardFailed: Counter<string>
  ) {
    this.logger.setContext(ExportGenerator.name)
  }

  // The row is read inside the context of the store of the job: with row security on, a row of another store is as good as none
  async generate(storeId: string, exportId: string, lastAttempt: boolean): Promise<void> {
    const row = await this.jobContext.forStore(storeId, () =>
      this.prisma.client.export.findFirst({ where: { id: exportId, storeId } })
    )
    if (row === null) {
      // Not a quiet skip: a row that its own store cannot see is a fault to look into (a deleted export is the usual cause)
      this.subjectMissing.inc({ job: JobNames.GENERATE_EXPORT })
      this.logger.error({ exportId, storeId }, 'the export of the job was not found for its store')
      return
    }
    // Already settled: a job that arrives twice makes the file once
    if (row.status !== ExportStatus.PENDING) return

    // Who asked may have lost the permission, or the place in the store, since: what the file holds is decided now, not at the request.
    // Nothing is written for a requester who may no longer take this kind out (not even a count), and the row says so.
    let held: readonly Permission[] | null
    try {
      held = await currentPermissionsOfRequester(
        this.prisma,
        this.jobContext,
        row.storeId,
        row.requestedBy
      )
    } catch (error) {
      // A read that fails on the last attempt settles the row: a row left pending holds the requester's place in the active ceiling
      this.logger.error(
        { exportId, errorName: errorName(error) },
        'the permissions of the requester of an export could not be read'
      )
      if (lastAttempt) await this.fail(row)
      throw error
    }
    if (!accessOfRequester(row.type, held).allowed || held === null) {
      this.logger.warn(
        { exportId, storeId, type: row.type },
        'an export was cancelled: its requester no longer holds the permissions of its kind'
      )
      await this.fail(row, ErrorCodes.PERMISSION_DENIED)
      throw new UnrecoverableError('the requester of the export no longer holds its permissions')
    }

    const plan = this.planOf(row, held)
    if (plan === null) {
      await this.fail(row)
      throw new UnrecoverableError('the export row does not fit its kind')
    }

    const filename = `${row.type}-${new Date().toISOString().slice(0, 10)}.${plan.extension}`
    const key = StorageKeys.export(row.storeId, row.id, filename)
    try {
      // The count only feeds the bar: a query that fails must not fail the file
      const total = await plan.count().catch((error: unknown) => {
        this.logger.warn(
          { exportId, errorName: errorName(error) },
          'an export could not be counted'
        )
        return 0
      })
      const progress = new ExportProgress(this.prisma, this.jobContext, row, total)
      // A retry starts over: the bar of the attempt that died must not stay where it was
      progress.start()
      const { rowCount } = await plan.write(key, done => progress.report(done))
      // The permissions were read before the file was written, which can take long: read again now, before the row points at the file.
      // A requester who lost any of them in between gets no file, and the file is deleted (the download is also gated live).
      let covered: boolean
      try {
        covered = await this.stillCovered(row, plan.used)
      } catch (error) {
        // A read that fails is not a yes. The file is made and no row points at it: it goes now, because a retry on another day
        // writes under another name and would never overwrite it
        await this.discard(row, key)
        throw error
      }
      if (!covered) {
        this.logger.warn(
          { exportId, storeId, type: row.type },
          'an export was cancelled: its requester lost permissions while the file was written'
        )
        // The file first: a row that fails to settle must not leave the file behind
        await this.discard(row, key)
        await this.fail(row, ErrorCodes.PERMISSION_DENIED)
        throw new PermissionLostError()
      }
      const settled = await this.jobContext.forStore(row.storeId, () =>
        this.prisma.client.export.updateMany({
          // Not over a row that settled meanwhile
          where: { id: row.id, storeId: row.storeId, status: ExportStatus.PENDING },
          data: {
            status: ExportStatus.READY,
            key,
            rowCount,
            // The version of the columns this code wrote, kept with the file: the download is a signed URL, with no header of ours
            formatVersion: csvFormatVersionWritten(row.type, row.format),
            progress: null,
            completedAt: new Date(),
            error: null
          }
        })
      )
      if (settled.count === 0) {
        // The row settled meanwhile (given up, failed): nothing will ever point at this file
        await this.discard(row, key)
        return
      }
      this.audit.log({
        action: ExportAuditActions[row.type as ExportType],
        actor: auditActorOfRequester(row.requestedBy),
        storeId: row.storeId,
        resourceType: 'export',
        resourceId: row.id,
        metadata: {
          type: row.type,
          format: row.format,
          rowCount,
          filters: auditFiltersOf(row.filters),
          ...auditViaOfRequester(row.requestedBy)
        }
      })
      await this.announce(Events.EXPORT_READY, row)
    } catch (error) {
      // Already settled and its file deleted where it was thrown
      if (error instanceof PermissionLostError) throw error
      this.logger.error({ exportId, errorName: errorName(error) }, 'an export could not be written')
      // A text that names too many customers (it grew since the request) finds the same on every attempt: the export says so and stops
      if (error instanceof PlatformException && error.code === ErrorCodes.SEARCH_TOO_BROAD) {
        // The file first: a row that fails to settle must not leave the file behind
        await this.discard(row, key)
        await this.fail(row, ErrorCodes.SEARCH_TOO_BROAD)
        throw new UnrecoverableError(error.message)
      }
      if (error instanceof ZipTooLargeError || error instanceof ZipEmptyError) {
        // Trying again finds the same files
        const code =
          error instanceof ZipTooLargeError ? ErrorCodes.EXPORT_TOO_LARGE : ErrorCodes.EXPORT_EMPTY
        await this.discard(row, key)
        await this.fail(row, code)
        throw new UnrecoverableError(error.message)
      }
      if (lastAttempt) {
        await this.discard(row, key)
        await this.fail(row)
      }
      throw error
    }
  }

  // null when the row holds a kind this step does not make, or filters that do not fit their schema
  private planOf(row: ExportRow, held: readonly Permission[]): ExportPlan | null {
    const { type, storeId, filters } = row
    const kindPermissions: readonly Permission[] =
      ExportTypePermissions[type as keyof typeof ExportTypePermissions] ?? []
    if (type === ExportTypes.CUSTOMERS) {
      const parsed = customersExportFiltersSchema.safeParse(filters ?? {})
      if (!parsed.success) return null
      const source = customersExportSource(this.prisma, this.jobContext, storeId, parsed.data)
      return {
        extension: ExportFileExtensions.CSV,
        count: source.count,
        write: (key, onProgress) => this.writer.write(key, source, onProgress),
        used: kindPermissions
      }
    }
    if (type === ExportTypes.CONVERSATIONS) {
      const parsed = conversationsExportFiltersSchema.safeParse(filters)
      if (!parsed.success) return null
      const viewer = narrowedViewer(parsed.data.viewer, held)
      const source = conversationsExportSource(this.prisma, this.jobContext, storeId, {
        ...parsed.data,
        viewer
      })
      return {
        extension: ExportFileExtensions.CSV,
        count: source.count,
        write: (key, onProgress) => this.writer.write(key, source, onProgress),
        used: [...kindPermissions, ...viewer.held]
      }
    }
    if (type === ExportTypes.ORDERS) {
      const parsed = ordersExportFiltersSchema.safeParse(filters ?? {})
      if (!parsed.success) return null
      const source = ordersExportSource(this.prisma, this.jobContext, storeId, parsed.data)
      return {
        extension: ExportFileExtensions.CSV,
        count: source.count,
        write: (key, onProgress) => this.writer.write(key, source, onProgress),
        used: kindPermissions
      }
    }
    if (type === ExportTypes.AUDIT_LOG) {
      const parsed = auditLogExportFiltersSchema.safeParse(filters ?? {})
      if (!parsed.success) return null
      const source = auditLogExportSource(this.prisma, this.jobContext, storeId, parsed.data)
      return {
        extension: ExportFileExtensions.CSV,
        count: source.count,
        write: (key, onProgress) => this.writer.write(key, source, onProgress),
        used: kindPermissions
      }
    }
    if (type === ExportTypes.ANALYTICS) {
      const parsed = analyticsExportFiltersSchema.safeParse(filters)
      const format = ReportFormatExtensions[row.format as keyof typeof ReportFormatExtensions]
      if (!parsed.success || format === undefined) return null
      const analytics = parsed.data
      return {
        extension: format,
        count: () => Promise.resolve(this.analyticsWriter.rowCount(analytics)),
        write: (key, onProgress) =>
          this.analyticsWriter.write(
            key,
            row,
            row.format as AnalyticsFileFormat,
            analytics,
            onProgress
          ),
        used: kindPermissions
      }
    }
    if (type === ExportTypes.MEDIA_ZIP) {
      const parsed = mediaZipFiltersSchema.safeParse(filters)
      if (!parsed.success) return null
      const viewer = narrowedViewer(parsed.data.viewer, held)
      const source = mediaZipSource(this.prisma, this.jobContext, storeId, {
        ...parsed.data,
        viewer
      })
      return {
        extension: ExportFileExtensions.ZIP,
        count: source.count,
        write: (key, onProgress) => this.zipWriter.write(key, source, onProgress),
        used: [...kindPermissions, ...viewer.held]
      }
    }
    return null
  }

  // Reads the permissions of the requester again. A read that fails is not a yes: the error goes up (the catch discards the file).
  private async stillCovered(row: ExportRow, used: readonly Permission[]): Promise<boolean> {
    const held = await currentPermissionsOfRequester(
      this.prisma,
      this.jobContext,
      row.storeId,
      row.requestedBy
    )
    return fileStillCovered(row.type, used, held)
  }

  // A file with personal data that no `ready` row points to is never deleted by the expiry of ready rows, so a file that the bucket
  // refuses to delete is not forgotten: the failure is logged (no ids of people) and counted, and the row keeps the key, which is what
  // the sweep of the cleanup looks for (it also lists the prefix of the export, so a row that cannot be written is found too)
  private async discard(row: ExportRow, key: string): Promise<void> {
    try {
      await this.storage.delete(key)
      return
    } catch (error) {
      this.logger.error(
        { exportId: row.id, errorName: errorName(error) },
        'an export file could not be discarded'
      )
      this.discardFailed.inc({ stage: ExportDiscardStages.WORKER })
    }
    try {
      await this.jobContext.forStore(row.storeId, () =>
        this.prisma.client.export.updateMany({
          // Never over a ready row: its key is the file that people download
          where: { id: row.id, storeId: row.storeId, status: { not: ExportStatus.READY } },
          data: { key }
        })
      )
    } catch (error) {
      this.logger.error(
        { exportId: row.id, errorName: errorName(error) },
        'an export file that could not be discarded could not be marked on its row'
      )
    }
  }

  // Marks the row failed and tells its owner, only if this call is the one that settled it
  private async fail(row: ExportRow, code: string = ErrorCodes.EXPORT_FAILED): Promise<void> {
    const settled = await this.jobContext.forStore(row.storeId, () =>
      this.prisma.client.export.updateMany({
        where: { id: row.id, storeId: row.storeId, status: ExportStatus.PENDING },
        data: {
          status: ExportStatus.FAILED,
          progress: null,
          error: code,
          completedAt: new Date()
        }
      })
    )
    if (settled.count > 0) await this.announce(Events.EXPORT_FAILED, row)
  }

  // Ids and the kind only. The row is already settled, a retry would not announce it again, so a
  // failure here is logged and must not fail the job: the center shows the state when it is opened.
  private async announce(
    event: typeof Events.EXPORT_READY | typeof Events.EXPORT_FAILED,
    row: ExportRow
  ): Promise<void> {
    try {
      await this.jobContext.forStore(row.storeId, () =>
        publishExportSettled(this.prisma, this.events, event, row)
      )
    } catch (error) {
      this.logger.warn(
        { exportId: row.id, errorName: errorName(error) },
        'an export was not announced'
      )
    }
  }
}

// The filters of an export as the audit entry keeps them. The entry is immutable and the erasure of a customer cannot reach it, so
// the text a person typed to search (a name, an e-mail, a phone) is never copied into it: only that there was one.
// The version of the CSV format the file of this kind is written in by this code; null for a kind the history of the formats does not cover
export function csvFormatVersionWritten(type: string, format: string): number | null {
  const id = Object.hasOwn(CsvFormatOfExportType, type) ? CsvFormatOfExportType[type] : undefined
  return id === undefined || format !== ExportFormats.CSV ? null : currentCsvFormatVersion(id)
}

function auditFiltersOf(filters: unknown): Record<string, unknown> {
  if (filters === null || typeof filters !== 'object' || Array.isArray(filters)) return {}
  const { q, ...rest } = filters as Record<string, unknown>
  return q === undefined ? rest : { ...rest, hasText: true }
}
