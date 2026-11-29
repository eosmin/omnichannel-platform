// The format of a CSV the accountant or an auditor reads from a file is a contract: a column that is renamed, moved or removed breaks
// whoever reads the file by name or by position. The file carries only rows (no version row or column: a spreadsheet and the accountant's own
// macros read it as it is), so the version travels in the headers of the answer and is pinned here.
//
// The history of a format is append-only: one entry per version, each with the SHA-256 of the JSON of its columns
// (`JSON.stringify(columns)`, UTF-8, hex). The current version is the last entry. A test recomputes the fingerprint of the columns the
// generator writes today and fails when it is not the last entry's: to change a column, append a new entry with the next version (and say
// in the plan what moved), never edit one in place.
//
// What the fingerprint covers is the NAMES and the ORDER of the columns, and nothing of what a column holds: a column that goes from cents to
// decimals, a new rounding or another set of rows keeps the same fingerprint. The golden bytes of `finance-csv-golden.spec.ts` guard that, and a
// change of meaning is a new version all the same: append the entry (with the same columns, a version bump is valid) and say what moved.
export enum CsvFormatId {
  FINANCE_JOURNAL = 'finance_journal',
  FINANCE_LEDGER = 'finance_ledger',
  FINANCE_TRIAL_BALANCE = 'finance_trial_balance',
  FINANCE_STATEMENT = 'finance_statement',
  FINANCE_AGING = 'finance_aging',
  FINANCE_VAT_REPORT = 'finance_vat_report',
  FINANCE_MARGIN = 'finance_margin'
}

// The headers that travel beside the file: which format it is and which version of it
export const CsvFormatHeaders = {
  FORMAT: 'X-Csv-Format',
  VERSION: 'X-Csv-Format-Version'
} as const

export interface CsvFormatVersion {
  readonly version: number
  readonly columnsSha256: string
}

export const CsvFormatHistory: Readonly<Record<CsvFormatId, readonly CsvFormatVersion[]>> = {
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

// The version a file of this format is written in today: the last of its history
export function currentCsvFormatVersion(id: CsvFormatId): number {
  const history = CsvFormatHistory[id]
  return history[history.length - 1]?.version ?? 0
}
