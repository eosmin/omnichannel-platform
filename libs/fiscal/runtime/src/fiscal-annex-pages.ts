import { FiscalAnnexLimits } from '@platform/core/domain'
import { ErrorCodes, HttpStatusCodes, PlatformException } from '@platform/core/errors'

// What a page of a query by id is asked with: how many, and where the last one ended
export interface AnnexPaging {
  take: number
  cursor?: { id: string }
  skip?: number
}

// The pages of a query by id, one at a time, never past the cap on the documents of a file: the count is checked before a page is used, so the
// memory a file takes is bounded however many pages the month has. `fetch` gets the paging of the page and `onPage` its rows
export async function eachAnnexPage<T extends { id: string }>(
  fetch: (paging: AnnexPaging) => Promise<T[]>,
  onPage: (page: T[]) => void | Promise<void>
): Promise<void> {
  let read = 0
  let after: string | undefined
  for (;;) {
    const cursor = after
    const page = await fetch({
      take: FiscalAnnexLimits.PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 })
    })
    read += page.length
    if (read > FiscalAnnexLimits.MAX_DOCUMENTS) {
      throw new PlatformException(
        ErrorCodes.EXPORT_TOO_LARGE,
        'the annex would be made from more documents than one file: narrow the month',
        HttpStatusCodes.BAD_REQUEST
      )
    }
    await onPage(page)
    const last = page.at(-1)
    if (page.length < FiscalAnnexLimits.PAGE_SIZE || last === undefined) return
    after = last.id
  }
}
