import { ExportStatus } from '@platform/core/queues'

import { exportContentType, exportView } from './exports.views'

const now = new Date('2026-11-01T12:00:00.000Z')
const row = {
  id: 'e1',
  type: 'customers',
  format: 'csv',
  status: ExportStatus.READY,
  key: 'stores/s/exports/e1/customers-2026-11-01.csv',
  rowCount: 3,
  formatVersion: 1 as number | null,
  progress: null,
  error: null,
  createdAt: new Date('2026-11-01T10:00:00.000Z'),
  completedAt: new Date('2026-11-01T10:01:00.000Z'),
  expiresAt: new Date('2026-11-08T10:00:00.000Z')
}

describe('exportView', () => {
  it('names the file by the last part of its key and never shows the key', () => {
    const view = exportView(row, now)
    expect(view.filename).toBe('customers-2026-11-01.csv')
    expect(JSON.stringify(view)).not.toContain('stores/s')
  })

  it('reports a ready export past its date as expired, before the cleanup marks the row', () => {
    expect(
      exportView({ ...row, expiresAt: new Date('2026-11-01T11:59:59.000Z') }, now).status
    ).toBe(ExportStatus.EXPIRED)
    expect(exportView(row, now).status).toBe(ExportStatus.READY)
  })

  it('shows the progress only while the file is being prepared', () => {
    const pending = { ...row, status: ExportStatus.PENDING, key: null, progress: 40 }
    expect(exportView(pending, now).progress).toBe(40)
    expect(exportView({ ...pending, status: ExportStatus.FAILED }, now).progress).toBeNull()
    expect(exportView({ ...row, progress: 99 }, now).progress).toBeNull()
  })

  it('tells the format of a CSV of the worker and the version it was written in', () => {
    expect(exportView({ ...row, formatVersion: 2 }, now)).toMatchObject({
      formatId: 'export_customers',
      formatVersion: 2
    })
    expect(exportView({ ...row, type: 'orders' }, now).formatId).toBe('export_orders')
    expect(exportView({ ...row, type: 'conversations' }, now).formatId).toBe('export_conversations')
    expect(exportView({ ...row, type: 'audit_log' }, now).formatId).toBe('export_audit_log')
  })

  it('reads a file with no version as version 1 (made before the column), and still tells it for a ready file past its date', () => {
    expect(exportView({ ...row, formatVersion: null }, now).formatVersion).toBe(1)
    const late = exportView({ ...row, expiresAt: new Date('2026-11-01T11:00:00.000Z') }, now)
    expect(late.status).toBe(ExportStatus.EXPIRED)
    expect(late.formatVersion).toBe(1)
  })

  it('tells a version the history does not know as the row says it, and never throws on a list', () => {
    // A row written by a newer build (version 3 with no entry here) must not break the list of exports: the view repeats what the row says
    expect(exportView({ ...row, formatVersion: 3 }, now)).toMatchObject({
      formatId: 'export_customers',
      formatVersion: 3
    })
  })

  it('keeps telling the format of a file the cleanup has expired, and of none that is not a CSV', () => {
    expect(exportView({ ...row, status: ExportStatus.EXPIRED }, now)).toMatchObject({
      formatId: 'export_customers',
      formatVersion: 1
    })
    expect(exportView({ ...row, format: 'excel' }, now).formatId).toBeNull()
    // A ZIP keeps no version even if a row carried one, and a name from the prototype is no kind of export
    expect(
      exportView({ ...row, type: 'media_zip', format: 'zip', formatVersion: 1 }, now)
    ).toMatchObject({ formatId: null, formatVersion: null })
    expect(exportView({ ...row, type: 'constructor' }, now).formatId).toBeNull()
  })

  it('tells no format for a file that is not made or a kind with no CSV of the history', () => {
    const pending = { ...row, status: ExportStatus.PENDING, key: null, formatVersion: null }
    expect(exportView(pending, now)).toMatchObject({ formatId: null, formatVersion: null })
    expect(exportView({ ...pending, status: ExportStatus.FAILED }, now).formatId).toBeNull()
    expect(exportView({ ...row, type: 'media_zip', format: 'zip' }, now).formatId).toBeNull()
    expect(
      exportView({ ...row, type: 'analytics', formatVersion: null }, now).formatVersion
    ).toBeNull()
  })

  it('has no file name while the file is not made', () => {
    expect(exportView({ ...row, status: ExportStatus.PENDING, key: null }, now).filename).toBeNull()
  })
})

describe('exportContentType', () => {
  it('tells a zip from a csv', () => {
    expect(exportContentType('zip')).toBe('application/zip')
    expect(exportContentType('csv')).toContain('text/csv')
  })
})
