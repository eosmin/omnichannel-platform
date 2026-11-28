import { FiscalAnnexNotices } from '@platform/core/domain'

// What an annex left out on purpose, read from the header the api answers with (`code=count` pairs, counts only: no name of a person, a
// supplier or a document is ever in it). A code the screen has no words for is dropped, and so is a count that is not a whole positive
// number: the header is not trusted to be well made.
export interface AnnexNotice {
  code: (typeof FiscalAnnexNotices)[keyof typeof FiscalAnnexNotices]
  count: number
}

const KNOWN: readonly string[] = Object.values(FiscalAnnexNotices)

export function parseAnnexNotices(header: string | null): AnnexNotice[] {
  if (header === null || header.trim() === '') return []
  const counts = new Map<AnnexNotice['code'], number>()
  for (const pair of header.split(',')) {
    const [code, raw, ...rest] = pair.trim().split('=')
    if (code === undefined || raw === undefined || rest.length > 0 || !KNOWN.includes(code)) {
      continue
    }
    if (!/^\d{1,9}$/.test(raw)) continue
    const count = Number(raw)
    // A code repeated is one notice with the counts added
    if (count > 0) {
      const known = code as AnnexNotice['code']
      counts.set(known, (counts.get(known) ?? 0) + count)
    }
  }
  return [...counts].map(([code, count]) => ({ code, count }))
}
