import type { Response } from 'express'

import { CsvFormatHeaders, type CsvFormatId, currentCsvFormatVersion } from '@platform/core/exports'

// Says which format a financial file is and which version of it (the file itself carries only rows)
export function setCsvFormat(res: Response, format: CsvFormatId): void {
  res.setHeader(CsvFormatHeaders.FORMAT, format)
  res.setHeader(CsvFormatHeaders.VERSION, String(currentCsvFormatVersion(format)))
}
