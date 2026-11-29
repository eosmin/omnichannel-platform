export const ExportLimits = {
  // Rows read from the database per round trip while a file is written: the result is never held
  ROW_PAGE_SIZE: 500,
  // Exports of one store that may wait or run at once. A member who asks again while these run gets
  // a 429 instead of queueing a copy of the same personal data
  MAX_ACTIVE_PER_STORE: 3,
  // Exports of one plugin installation that may wait or run at once: a plugin that retries in a loop must not take the slots of the store
  // that the people of the team need (the ceiling above counts every row of the store)
  MAX_ACTIVE_PER_PLUGIN: 1,
  // A `pending` export older than this stops counting as active: its job was lost (a worker killed mid-run)
  ACTIVE_WINDOW_MINUTES: 60,
  // A `pending` export this old will never be made (the job is gone): the cleanup marks it failed
  PENDING_GIVE_UP_HOURS: 24,
  // Rows an audit log CSV may carry: a file that would be larger is refused with the range to narrow (EXPORT_TOO_LARGE), never cut short,
  // because a cut file looks like a whole one to an auditor. The count is taken when the file is asked for
  AUDIT_LOG_MAX_ROWS: 200_000,
  // A ZIP that moves no byte (none read from the bucket, none sent to it, no file opened) for this long is given up: a bucket that
  // stops answering would hold the job, its slot of the store and its place in the queue until the lock of the job is lost. A
  // pause between bytes, not the time of the whole ZIP, so a big ZIP that keeps moving is never cut
  ZIP_IDLE_TIMEOUT_MS: 120_000,
  // Rows the cleanup of expired files handles per run
  CLEANUP_BATCH: 100,
  // A `failed` or `expired` export is swept for files that no row names for this many days after it settled: a file that could not be
  // deleted when the export failed (the bucket was down) is looked for again, and after this it is left to the lifecycle of the bucket
  FILE_SWEEP_DAYS: 7,
  // A row that settled less than this ago is not swept: the worker that settled it may still be deleting its file
  FILE_SWEEP_GRACE_MINUTES: 60
} as const

// Where a file of an export failed to be deleted, the fixed label of the metric
export const ExportDiscardStages = { WORKER: 'worker', SWEEP: 'sweep' } as const

// The scope of the exclusive lock that makes the requests of one store take turns, so the ceilings above are checked one at a time
export const ExportLockScopes = { REQUEST: 'exports:request' } as const

// What the download tells the browser the bytes are
export const ExportContentTypes = {
  CSV: 'text/csv; charset=utf-8',
  ZIP: 'application/zip',
  EXCEL: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  PDF: 'application/pdf'
} as const

// The entry a media ZIP carries when files of the gallery were no longer in the bucket: one name per
// line, no prose, so it needs no language
export const MEDIA_ZIP_MISSING_ENTRY = 'missing.txt'

// The extension of the file of each format
export const ExportFileExtensions = { CSV: 'csv', ZIP: 'zip', EXCEL: 'xlsx', PDF: 'pdf' } as const

// A spreadsheet reads UTF-8 with accents only when the file starts with this mark
export const CSV_BOM = '﻿'

export const ExportTypes = {
  CONVERSATIONS: 'conversations',
  CUSTOMERS: 'customers',
  ORDERS: 'orders',
  AUDIT_LOG: 'audit_log',
  ANALYTICS: 'analytics',
  MEDIA_ZIP: 'media_zip'
} as const
export type ExportType = (typeof ExportTypes)[keyof typeof ExportTypes]

export const ExportFormats = { CSV: 'csv', EXCEL: 'excel', PDF: 'pdf', ZIP: 'zip' } as const
export type ExportFormat = (typeof ExportFormats)[keyof typeof ExportFormats]

// Export.status (TDD_01 §4). Exports expire after 7 days (DataRetentionPolicies.EXPORTS).
export const ExportStatus = {
  PENDING: 'pending',
  READY: 'ready',
  FAILED: 'failed',
  EXPIRED: 'expired'
} as const
export type ExportStatusType = (typeof ExportStatus)[keyof typeof ExportStatus]
