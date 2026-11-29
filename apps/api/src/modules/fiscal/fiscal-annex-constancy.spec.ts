import { FiscalAnnexNotices } from '@platform/core/domain'

import { movedSince, movedSincePurchases } from './fiscal-annex-constancy'

const sha = (letter: string): string => letter.repeat(64)

describe('movedSince', () => {
  const before = [
    { receiptId: 'r1', sourceSha256: sha('a') },
    { receiptId: 'r2', sourceSha256: sha('b') },
    { receiptId: 'r3', sourceSha256: sha('c') }
  ]

  it('only says that the month was exported before when nothing moved', () => {
    const now = before.map(item => ({ receiptId: item.receiptId, sha256: item.sourceSha256 }))
    expect(movedSince(before, now)).toEqual({ [FiscalAnnexNotices.RE_EXPORT]: 1 })
  })

  it('counts the receipts that changed, came in and went out, each apart', () => {
    const now = [
      { receiptId: 'r1', sha256: sha('a') },
      { receiptId: 'r2', sha256: sha('z') },
      { receiptId: 'r4', sha256: sha('d') },
      { receiptId: 'r5', sha256: sha('e') }
    ]
    expect(movedSince(before, now)).toEqual({
      [FiscalAnnexNotices.RE_EXPORT]: 1,
      [FiscalAnnexNotices.CHANGED_SINCE_EXPORT]: 1,
      [FiscalAnnexNotices.ADDED_SINCE_EXPORT]: 2,
      [FiscalAnnexNotices.REMOVED_SINCE_EXPORT]: 1
    })
  })

  it('reads an export with no receipts', () => {
    expect(movedSince([], [])).toEqual({ [FiscalAnnexNotices.RE_EXPORT]: 1 })
  })
})

describe('movedSincePurchases', () => {
  const before = [
    { purchaseId: 'p1', sourceSha256: sha('a'), included: true },
    { purchaseId: 'p2', sourceSha256: sha('b'), included: true }
  ]

  it('only says that the month was exported before when nothing moved', () => {
    const now = before.map(item => ({
      purchaseId: item.purchaseId,
      sha256: item.sourceSha256,
      included: true
    }))
    expect(movedSincePurchases(before, now)).toEqual({ [FiscalAnnexNotices.RE_EXPORT]: 1 })
  })

  it('counts a record whose invoice changed, one that came in and one that went out', () => {
    const now = [
      { purchaseId: 'p1', sha256: sha('z'), included: true },
      { purchaseId: 'p3', sha256: sha('c'), included: true }
    ]
    expect(movedSincePurchases(before, now)).toEqual({
      [FiscalAnnexNotices.RE_EXPORT]: 1,
      [FiscalAnnexNotices.CHANGED_SINCE_EXPORT]: 1,
      [FiscalAnnexNotices.ADDED_SINCE_EXPORT]: 1,
      [FiscalAnnexNotices.REMOVED_SINCE_EXPORT]: 1
    })
  })
})

describe('movedSincePurchases and a voided record', () => {
  const held = [
    { purchaseId: 'p1', sourceSha256: sha('a'), included: true },
    { purchaseId: 'p2', sourceSha256: sha('b'), included: true }
  ]

  it('counts a voided record that the last export held as removed, not as changed', () => {
    const now = [
      { purchaseId: 'p1', sha256: sha('a'), included: true },
      { purchaseId: 'p2', sha256: sha('voided'), included: false }
    ]
    expect(movedSincePurchases(held, now)).toEqual({
      [FiscalAnnexNotices.RE_EXPORT]: 1,
      [FiscalAnnexNotices.REMOVED_SINCE_EXPORT]: 1
    })
  })

  it('does not count a voided record that no export held, nor one voided in the last export too', () => {
    const before = [...held, { purchaseId: 'p3', sourceSha256: sha('c'), included: false }]
    const now = [
      { purchaseId: 'p1', sha256: sha('a'), included: true },
      { purchaseId: 'p2', sha256: sha('b'), included: true },
      { purchaseId: 'p3', sha256: sha('c'), included: false },
      { purchaseId: 'p4', sha256: sha('d'), included: false }
    ]
    expect(movedSincePurchases(before, now)).toEqual({ [FiscalAnnexNotices.RE_EXPORT]: 1 })
  })
})
