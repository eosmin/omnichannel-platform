import { createHash } from 'node:crypto'

import {
  CSV_BOM,
  CsvFormatHistory,
  CsvFormatId,
  CsvFormatOfExportType,
  csvHeader,
  currentCsvFormatVersion
} from '@platform/core/exports'
import { ExportTypes } from '@platform/core/queues'

import { AUDIT_LOG_COLUMNS } from './audit-log-export.source'
import { CONVERSATION_COLUMNS } from './conversations-export.source'
import { CUSTOMER_COLUMNS } from './customers-export.source'
import { csvFormatVersionWritten } from './export-generator.service'
import { ORDER_COLUMNS } from './orders-export.source'

// The CSVs of the worker go to the bucket and are downloaded by a signed URL: their format and version are kept on the row of the export
// (`exports.format_version`), pinned here the way the financial ones are in `finance-csv-format.spec.ts` of the api
const fingerprint = (columns: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(columns), 'utf8').digest('hex')

const WORKER_FORMATS = [
  CsvFormatId.EXPORT_ORDERS,
  CsvFormatId.EXPORT_CUSTOMERS,
  CsvFormatId.EXPORT_CONVERSATIONS,
  CsvFormatId.EXPORT_AUDIT_LOG
] as const

// The versions already published, written out: an entry of the history that changes or goes away breaks the contract (the history only
// grows). A new version is appended to the history and needs nothing here: the history must START with these.
const PUBLISHED: Readonly<
  Record<(typeof WORKER_FORMATS)[number], readonly { version: number; columnsSha256: string }[]>
> = {
  [CsvFormatId.EXPORT_ORDERS]: [
    {
      version: 1,
      columnsSha256: '20c0bfb70395099bf1e91af56a9ee3d271ad2432e27e86a60435a04848077aca'
    }
  ],
  [CsvFormatId.EXPORT_CUSTOMERS]: [
    {
      version: 1,
      columnsSha256: '99142ef418171f298fe817bed117c59840ca5558969fc1b49afb6db0cce964e0'
    }
  ],
  [CsvFormatId.EXPORT_CONVERSATIONS]: [
    {
      version: 1,
      columnsSha256: '10632615219c374a578d13f59cffb09eda5aa39ebb7cf76ba0dbaf82967aaff0'
    }
  ],
  [CsvFormatId.EXPORT_AUDIT_LOG]: [
    {
      version: 1,
      columnsSha256: 'd8f1252239d3c292edb5b0bd145b86b81fe85b503a01c74f718e0310f0d2700d'
    }
  ]
}

// What each CSV of the worker writes today, by format
const WRITTEN: Readonly<Record<(typeof WORKER_FORMATS)[number], readonly string[]>> = {
  [CsvFormatId.EXPORT_ORDERS]: ORDER_COLUMNS,
  [CsvFormatId.EXPORT_CUSTOMERS]: CUSTOMER_COLUMNS,
  [CsvFormatId.EXPORT_CONVERSATIONS]: CONVERSATION_COLUMNS,
  [CsvFormatId.EXPORT_AUDIT_LOG]: AUDIT_LOG_COLUMNS
}

// The header line of each file, byte for byte (the BOM and the line ending included): the file is the same as before the versions
const GOLDEN_HEADERS: Readonly<Record<(typeof WORKER_FORMATS)[number], string>> = {
  [CsvFormatId.EXPORT_ORDERS]: csvHeader(ORDER_COLUMNS),
  [CsvFormatId.EXPORT_CUSTOMERS]: csvHeader(CUSTOMER_COLUMNS),
  [CsvFormatId.EXPORT_CONVERSATIONS]: csvHeader(CONVERSATION_COLUMNS),
  [CsvFormatId.EXPORT_AUDIT_LOG]: csvHeader(AUDIT_LOG_COLUMNS)
}

describe('the version of the format of a CSV of the worker', () => {
  it.each(WORKER_FORMATS)(
    'is pinned to the columns %s writes: a column that changes needs a new version',
    format => {
      const history = CsvFormatHistory[format]

      expect(history[history.length - 1]?.columnsSha256).toBe(fingerprint(WRITTEN[format]))
    }
  )

  it.each(WORKER_FORMATS)('counts %s as 1, 2, 3... and only grows', format => {
    const history = CsvFormatHistory[format]

    expect(history.map(entry => entry.version)).toEqual(history.map((_, index) => index + 1))
    expect(new Set(history.map(entry => entry.columnsSha256)).size).toBe(history.length)
    expect(currentCsvFormatVersion(format)).toBe(history.length)
    expect(history.slice(0, PUBLISHED[format].length)).toEqual(PUBLISHED[format])
  })

  it('maps every kind of export that writes a CSV of the worker to its format, and no other kind', () => {
    expect(CsvFormatOfExportType).toEqual({
      [ExportTypes.ORDERS]: CsvFormatId.EXPORT_ORDERS,
      [ExportTypes.CUSTOMERS]: CsvFormatId.EXPORT_CUSTOMERS,
      [ExportTypes.CONVERSATIONS]: CsvFormatId.EXPORT_CONVERSATIONS,
      [ExportTypes.AUDIT_LOG]: CsvFormatId.EXPORT_AUDIT_LOG
    })
  })

  // The worker writes `currentCsvFormatVersion` (never a literal 1), so version 2 needs no change there. When a second entry exists this test
  // must give way to a case with the version simulated (a history of two entries, the row written with 2, a NULL decided as the plan says)
  // A file with no version is read as version 1: true only while the history has one entry. Whoever appends version 2 must first decide what
  // a NULL means (a file of an old worker during a rolling deploy), then change this test with that decision
  it.each(WORKER_FORMATS)(
    'still has one version of %s, the only case where a NULL is read as 1',
    format => {
      expect(CsvFormatHistory[format]).toHaveLength(1)
    }
  )

  it.each(WORKER_FORMATS)('writes the current version of %s on a CSV file', format => {
    const type = Object.entries(CsvFormatOfExportType).find(([, id]) => id === format)?.[0] ?? ''

    expect(csvFormatVersionWritten(type, 'csv')).toBe(currentCsvFormatVersion(format))
  })

  it('writes no version for a file that is not a CSV, a kind with no CSV format, or a name of the prototype', () => {
    expect(csvFormatVersionWritten(ExportTypes.ORDERS, 'excel')).toBeNull()
    expect(csvFormatVersionWritten(ExportTypes.ORDERS, 'zip')).toBeNull()
    expect(csvFormatVersionWritten(ExportTypes.MEDIA_ZIP, 'zip')).toBeNull()
    expect(csvFormatVersionWritten(ExportTypes.MEDIA_ZIP, 'csv')).toBeNull()
    expect(csvFormatVersionWritten('constructor', 'csv')).toBeNull()
  })

  it.each(WORKER_FORMATS)('writes the header of %s as it did before the versions', format => {
    // The names, in their order, after the mark of a spreadsheet
    expect(GOLDEN_HEADERS[format]).toBe(`${CSV_BOM}${WRITTEN[format].join(',')}\r\n`)
  })
})
