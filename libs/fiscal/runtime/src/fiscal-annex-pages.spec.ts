import { FiscalAnnexLimits } from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'

import { type AnnexPaging, eachAnnexPage } from './fiscal-annex-pages'

const SIZE = FiscalAnnexLimits.PAGE_SIZE
const rows = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `r${String(from + index).padStart(6, '0')}` }))

// A table of `total` rows read by id, as the query does
function table(total: number) {
  const asked: AnnexPaging[] = []
  const all = rows(0, total)
  const fetch = (paging: AnnexPaging) => {
    asked.push(paging)
    const start =
      paging.cursor === undefined
        ? 0
        : all.findIndex(row => row.id === paging.cursor?.id) + (paging.skip ?? 0)
    return Promise.resolve(all.slice(start, start + paging.take))
  }
  return { fetch, asked }
}

describe('eachAnnexPage', () => {
  it('reads an empty month once and hands over an empty page', async () => {
    const { fetch, asked } = table(0)
    const seen: number[] = []
    await eachAnnexPage(fetch, page => void seen.push(page.length))
    expect(seen).toEqual([0])
    expect(asked).toEqual([{ take: SIZE }])
  })

  it('stops after one page that is not full, with no second read', async () => {
    const { fetch, asked } = table(SIZE - 1)
    const seen: number[] = []
    await eachAnnexPage(fetch, page => void seen.push(page.length))
    expect(seen).toEqual([SIZE - 1])
    expect(asked).toHaveLength(1)
  })

  it('walks the pages from the last id of each one, once each row, and ends on a short page', async () => {
    const { fetch, asked } = table(SIZE * 2 + 5)
    const ids: string[] = []
    await eachAnnexPage(fetch, page => void ids.push(...page.map(row => row.id)))
    expect(ids).toEqual(rows(0, SIZE * 2 + 5).map(row => row.id))
    expect(asked).toEqual([
      { take: SIZE },
      { take: SIZE, cursor: { id: `r${String(SIZE - 1).padStart(6, '0')}` }, skip: 1 },
      { take: SIZE, cursor: { id: `r${String(SIZE * 2 - 1).padStart(6, '0')}` }, skip: 1 }
    ])
  })

  it('reads one more page when the last one is exactly full, and stops on the empty one', async () => {
    const { fetch, asked } = table(SIZE)
    const seen: number[] = []
    await eachAnnexPage(fetch, page => void seen.push(page.length))
    expect(seen).toEqual([SIZE, 0])
    expect(asked).toHaveLength(2)
  })

  it('refuses past the cap before the page is used, however many pages are left', async () => {
    const pages = Math.floor(FiscalAnnexLimits.MAX_DOCUMENTS / SIZE) + 1
    const { fetch } = table(pages * SIZE)
    const used: number[] = []
    await expect(eachAnnexPage(fetch, page => void used.push(page.length))).rejects.toMatchObject({
      code: ErrorCodes.EXPORT_TOO_LARGE
    })
    // the page that went over the cap was never handed to the caller
    expect(used.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(
      FiscalAnnexLimits.MAX_DOCUMENTS
    )
  })
})
