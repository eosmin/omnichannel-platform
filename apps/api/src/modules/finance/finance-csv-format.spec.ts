import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { CsvFormatHistory, CsvFormatId, currentCsvFormatVersion } from '@platform/core/exports'

import { MARGIN_CSV_COLUMNS } from './finance-margin.csv'
import {
  JOURNAL_CSV_COLUMNS,
  LEDGER_CSV_COLUMNS,
  TRIAL_BALANCE_CSV_COLUMNS
} from './finance-reports.csv'
import { agingCsvColumns, STATEMENT_CSV_COLUMNS } from './finance-statements.csv'
import { VAT_REPORT_COLUMNS } from './finance-vat-report.csv'

// The fingerprint of a list of columns, as the history of the formats defines it
const fingerprint = (columns: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(columns), 'utf8').digest('hex')

// The versions that are already published, written out here: an entry of the history that changes or goes away is a break of the contract
// (the history only grows). A new version is appended to the history and needs nothing here: the history must START with these.
const PUBLISHED: Readonly<
  Record<CsvFormatId, readonly { version: number; columnsSha256: string }[]>
> = {
  [CsvFormatId.FINANCE_JOURNAL]: [
    {
      version: 1,
      columnsSha256: '8b5b17ee49ac8af585a0d318bb290dc43d833eaff410c69c59f4f64ebfec54e1'
    }
  ],
  [CsvFormatId.FINANCE_LEDGER]: [
    {
      version: 1,
      columnsSha256: '3221910f399e0ca92f788b81b6071d8a2da9f29526ebe61760162046e1090ca4'
    }
  ],
  [CsvFormatId.FINANCE_TRIAL_BALANCE]: [
    {
      version: 1,
      columnsSha256: '5147f1ccf825899cc7b41fc2bd7e96bf2eaae05dc121aa911ed5243d404a5d1e'
    }
  ],
  [CsvFormatId.FINANCE_STATEMENT]: [
    {
      version: 1,
      columnsSha256: 'f2366fd0b4135179b14aa2d1a7cb9e1339498967c60a497cdd99a0cdd20d85aa'
    }
  ],
  [CsvFormatId.FINANCE_AGING]: [
    {
      version: 1,
      columnsSha256: '64d52acf00f88f7b1e4e185e20feb5919d26487d27b70ef4f79521f55badd092'
    }
  ],
  [CsvFormatId.FINANCE_VAT_REPORT]: [
    {
      version: 1,
      columnsSha256: '8572f7eb9f6ac4c23a319877f5b7c1d6667acf74c5bb59bd54bbf3cf1a278469'
    }
  ],
  [CsvFormatId.FINANCE_MARGIN]: [
    {
      version: 1,
      columnsSha256: 'aab2941a8427aa24af99e7248af0d4bfb6fc31c582cbbce5a683e1ff0f83d6fc'
    }
  ]
}

// What each financial file writes today, by format
const WRITTEN: Readonly<Record<CsvFormatId, readonly string[]>> = {
  [CsvFormatId.FINANCE_JOURNAL]: JOURNAL_CSV_COLUMNS,
  [CsvFormatId.FINANCE_LEDGER]: LEDGER_CSV_COLUMNS,
  [CsvFormatId.FINANCE_TRIAL_BALANCE]: TRIAL_BALANCE_CSV_COLUMNS,
  [CsvFormatId.FINANCE_STATEMENT]: STATEMENT_CSV_COLUMNS,
  [CsvFormatId.FINANCE_AGING]: agingCsvColumns(),
  [CsvFormatId.FINANCE_VAT_REPORT]: VAT_REPORT_COLUMNS,
  [CsvFormatId.FINANCE_MARGIN]: MARGIN_CSV_COLUMNS
}

describe('the version of the format of a financial CSV', () => {
  it.each(Object.values(CsvFormatId))(
    'is pinned to the columns %s writes: a column that changes needs a new version',
    format => {
      const history = CsvFormatHistory[format]
      const last = history[history.length - 1]

      expect(last?.columnsSha256).toBe(fingerprint(WRITTEN[format]))
    }
  )

  it.each(Object.values(CsvFormatId))(
    'counts %s as 1, 2, 3... with a different set of columns in each version',
    format => {
      const history = CsvFormatHistory[format]

      expect(history.map(entry => entry.version)).toEqual(history.map((_, index) => index + 1))
      expect(new Set(history.map(entry => entry.columnsSha256)).size).toBe(history.length)
      expect(currentCsvFormatVersion(format)).toBe(history.length)
    }
  )

  it.each(Object.values(CsvFormatId))(
    'keeps every published version of %s as it was, and the history only grows',
    format => {
      const history = CsvFormatHistory[format]
      const published = PUBLISHED[format]

      expect(history.slice(0, published.length)).toEqual(published)
    }
  )

  it('tells two lists of the same columns in another order apart', () => {
    expect(fingerprint(['a', 'b'])).not.toBe(fingerprint(['b', 'a']))
  })

  it('goes through one helper in every financial CSV endpoint, so none ships without its format', () => {
    // The legal books keep their own version (the layout of each organization); every other CSV of this folder is told what it is by
    // `attachment` of `finance-csv-format.ts`, the only place that names the content type
    const allowed = new Set(['finance-csv-format.ts', 'finance-books.controller.ts'])
    const naming = readdirSync(__dirname).filter(
      name =>
        name.endsWith('.ts') &&
        !name.endsWith('.spec.ts') &&
        readFileSync(join(__dirname, name), 'utf8').includes('ExportContentTypes.CSV')
    )

    expect(naming.filter(name => !allowed.has(name))).toEqual([])
  })

  it('has a history for every format and no more', () => {
    expect(Object.keys(CsvFormatHistory).sort()).toEqual(Object.values(CsvFormatId).sort())
    expect(Object.keys(WRITTEN).sort()).toEqual(Object.values(CsvFormatId).sort())
  })
})
