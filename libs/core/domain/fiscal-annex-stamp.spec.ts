import { excludedSubjectInvoiceStamp, excludedSubjectInvoicesStamp } from './fiscal-annex-stamp'

const doc = (over: Partial<Parameters<typeof excludedSubjectInvoiceStamp>[0]> = {}) => ({
  id: 'd1',
  status: 'accepted',
  voidClaimKey: null,
  voidEventCode: null,
  issuedAt: new Date('2026-11-05T18:00:00Z'),
  ...over
})

describe('the stamp of the invoices of one record', () => {
  it('is a dash when there is no live invoice and the stamp of the one there is, as before', () => {
    expect(excludedSubjectInvoicesStamp([])).toBe('-')
    expect(excludedSubjectInvoicesStamp([doc()])).toBe(excludedSubjectInvoiceStamp(doc()))
  })

  it('covers both the original and its substitute, in the order of their ids whatever the order they come in', () => {
    const original = doc({ id: 'b' })
    const substitute = doc({ id: 'a' })
    const both = excludedSubjectInvoicesStamp([original, substitute])
    expect(excludedSubjectInvoicesStamp([substitute, original])).toBe(both)
    expect(both).toBe(
      `${excludedSubjectInvoiceStamp(substitute)}|${excludedSubjectInvoiceStamp(original)}`
    )
    // A substitute that appears after the file was read changes it
    expect(both).not.toBe(excludedSubjectInvoicesStamp([original]))
  })

  it('does not change when only what is not part of the stamp changes, and does when an invalidation takes hold', () => {
    const base = excludedSubjectInvoicesStamp([doc()])
    expect(excludedSubjectInvoicesStamp([doc({ voidClaimKey: 'claim' })])).not.toBe(base)
    expect(excludedSubjectInvoicesStamp([doc({ voidEventCode: 'event' })])).not.toBe(base)
    expect(excludedSubjectInvoicesStamp([doc({ status: 'voided' })])).not.toBe(base)
  })
})
