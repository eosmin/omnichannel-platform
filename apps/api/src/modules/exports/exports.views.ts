import { type CsvFormatId, csvFormatOfExport, ExportContentTypes } from '@platform/core/exports'
import {
  ExportFormats,
  ExportStatus,
  type ExportStatusType,
  type ExportType
} from '@platform/core/queues'

export interface ExportView {
  id: string
  type: ExportType
  format: string
  // A `ready` export past its date is reported as `expired` even before the cleanup marks the row
  status: ExportStatusType
  filename: string | null
  rowCount: number | null
  // Which CSV format the file is and which version of its columns it was written in, so a reader of the file can tell a change of the columns
  // from the one it was built for. Null for a kind that is not a CSV of the history (a ZIP, a report) and until the file is ready; a file
  // written before the version was kept is version 1
  formatId: CsvFormatId | null
  formatVersion: number | null
  // How much of the file is written, 0 to 100, while it is being prepared; null before the worker has
  // counted and once the export is settled
  progress: number | null
  // An ErrorCode, never the text of an exception
  error: string | null
  createdAt: string
  completedAt: string | null
  expiresAt: string
}

export interface ExportDownload {
  url: string
  filename: string
  expiresInSeconds: number
}

// What an export row is read with: never the key of another store's file, never the filters
export const EXPORT_COLUMNS = {
  id: true,
  type: true,
  format: true,
  status: true,
  key: true,
  rowCount: true,
  formatVersion: true,
  progress: true,
  error: true,
  createdAt: true,
  completedAt: true,
  expiresAt: true
} as const

export interface ExportRow {
  id: string
  type: string
  format: string
  status: string
  key: string | null
  rowCount: number | null
  formatVersion: number | null
  progress: number | null
  error: string | null
  createdAt: Date
  completedAt: Date | null
  expiresAt: Date
}

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export function exportContentType(format: string): string {
  if (format === ExportFormats.ZIP) return ExportContentTypes.ZIP
  if (format === ExportFormats.EXCEL) return ExportContentTypes.EXCEL
  if (format === ExportFormats.PDF) return ExportContentTypes.PDF
  return ExportContentTypes.CSV
}

export function exportView(row: ExportRow, now: Date = new Date()): ExportView {
  const expired = row.status === ExportStatus.READY && row.expiresAt <= now
  // Only a file that was written has a version to tell: a ready one, and one the cleanup has expired since (the row keeps its version)
  const written = row.status === ExportStatus.READY || row.status === ExportStatus.EXPIRED
  const format =
    written && row.format === ExportFormats.CSV
      ? csvFormatOfExport(row.type, row.formatVersion)
      : null
  return {
    id: row.id,
    type: row.type as ExportType,
    format: row.format,
    status: expired ? ExportStatus.EXPIRED : (row.status as ExportStatusType),
    // Only a ready row names a file: a failed one may keep its key only so that a sweep deletes the file
    filename:
      row.status !== ExportStatus.READY || row.key === null
        ? null
        : (row.key.split('/').at(-1) ?? null),
    rowCount: row.rowCount,
    formatId: format?.formatId ?? null,
    formatVersion: format?.formatVersion ?? null,
    progress: row.status === ExportStatus.PENDING ? row.progress : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString()
  }
}
