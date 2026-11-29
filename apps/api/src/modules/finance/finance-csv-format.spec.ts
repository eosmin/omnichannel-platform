import { createHash } from 'node:crypto'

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

  it('has a history for every format and no more', () => {
    expect(Object.keys(CsvFormatHistory).sort()).toEqual(Object.values(CsvFormatId).sort())
    expect(Object.keys(WRITTEN).sort()).toEqual(Object.values(CsvFormatId).sort())
  })
})
