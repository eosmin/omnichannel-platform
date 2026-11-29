import { CsvFormatHeaders, type CsvFormatId, currentCsvFormatVersion } from '@platform/core/exports'

// The headers that say which format a financial file is and in which version (CsvFormatHistory)
export function expectCsvFormat(
  response: { headers: Record<string, unknown> },
  format: CsvFormatId
): void {
  expect(response.headers[CsvFormatHeaders.FORMAT.toLowerCase()]).toBe(format)
  expect(response.headers[CsvFormatHeaders.VERSION.toLowerCase()]).toBe(
    String(currentCsvFormatVersion(format))
  )
}
