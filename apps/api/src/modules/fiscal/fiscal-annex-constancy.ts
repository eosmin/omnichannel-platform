import { FiscalAnnexNotices } from '@platform/core/domain'

// The receipts of the last export of the month against the ones of this one
export function movedSince(
  before: readonly { receiptId: string; sourceSha256: string }[],
  now: readonly { receiptId: string; sha256: string }[]
): Record<string, number> {
  return movedById(
    before.map(item => ({ id: item.receiptId, sha256: item.sourceSha256 })),
    now.map(item => ({ id: item.receiptId, sha256: item.sha256 }))
  )
}

// The records of the annex 5 of the last export of the month against the ones of this one (D20b-3)
// A voided record is in the digests but not in the file (`included` false): the one that an export held and is voided now went out, the one that
// was never in the file is not counted at all
export function movedSincePurchases(
  before: readonly { purchaseId: string; sourceSha256: string; included: boolean }[],
  now: readonly { purchaseId: string; sha256: string; included: boolean }[]
): Record<string, number> {
  return movedById(
    before
      .filter(item => item.included)
      .map(item => ({ id: item.purchaseId, sha256: item.sourceSha256 })),
    now.filter(item => item.included).map(item => ({ id: item.purchaseId, sha256: item.sha256 }))
  )
}

// What moved between two lists of rows by id: the ones that changed, came in and went out, counted and never named
function movedById(
  before: readonly { id: string; sha256: string }[],
  now: readonly { id: string; sha256: string }[]
): Record<string, number> {
  const old = new Map(before.map(item => [item.id, item.sha256]))
  const current = new Map(now.map(item => [item.id, item.sha256]))
  let changed = 0
  let added = 0
  for (const [id, sha] of current) {
    const was = old.get(id)
    if (was === undefined) added += 1
    else if (was !== sha) changed += 1
  }
  let removed = 0
  for (const id of old.keys()) if (!current.has(id)) removed += 1
  const notices: Record<string, number> = { [FiscalAnnexNotices.RE_EXPORT]: 1 }
  if (changed > 0) notices[FiscalAnnexNotices.CHANGED_SINCE_EXPORT] = changed
  if (added > 0) notices[FiscalAnnexNotices.ADDED_SINCE_EXPORT] = added
  if (removed > 0) notices[FiscalAnnexNotices.REMOVED_SINCE_EXPORT] = removed
  return notices
}
