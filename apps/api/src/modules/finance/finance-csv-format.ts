import type { Response } from 'express'

import {
  CsvFormatHeaders,
  type CsvFormatId,
  currentCsvFormatVersion,
  ExportContentTypes,
  ExportFileExtensions
} from '@platform/core/exports'

// Says which format a financial file is and which version of it (the file itself carries only rows)
export function setCsvFormat(res: Response, format: CsvFormatId): void {
  res.setHeader(CsvFormatHeaders.FORMAT, format)
  res.setHeader(CsvFormatHeaders.VERSION, String(currentCsvFormatVersion(format)))
}

// What a financial file is told: it is a CSV attachment of a known format and no shared cache keeps it. Every financial CSV endpoint
// goes through here, so none can ship without its format.
// The `no-store` is said twice on purpose: here, for the answer, and by `@NoStore()` on the route, which is what the specs of the api read
// (`no-store-routes.integration.spec.ts` looks at the decorator of every GET). Do not remove one thinking the other is enough.
export function attachment(res: Response, name: string, format: CsvFormatId): void {
  setCsvFormat(res, format)
  res.setHeader('Content-Type', ExportContentTypes.CSV)
  res.setHeader('Content-Disposition', `attachment; filename="${name}.${ExportFileExtensions.CSV}"`)
  res.setHeader('Cache-Control', 'no-store')
}
