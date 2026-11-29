// What the blind index of the sellers of an organization still has to do: the rows with no hash and the rows whose hash names another key than the
// current one, LEAVING OUT the rows a person settled as unreadable (DSR-seller PR 2a: the decision stays on the list of marks, so it is never lost
// from sight). A pure `where` for the table of the purchases from an excluded subject, shared by the sweep that does it, by whoever must know
// whether the index is complete and by the list of what is unreadable: it is a count by the name of the key, and nothing is opened.
export function sellerIndexPendingWhere(
  organizationId: string,
  keyId: string
): {
  organizationId: string
  OR: ({ sellerDocumentHash: null } | { NOT: { sellerDocumentHash: { startsWith: string } } })[]
  NOT: { indexMark: { settledAt: { not: null } } }
} {
  return {
    organizationId,
    // A hash is `<key id>:<hex>`: the colon keeps the id of one key from being the start of another
    OR: [
      { sellerDocumentHash: null },
      { NOT: { sellerDocumentHash: { startsWith: `${keyId}:` } } }
    ],
    NOT: { indexMark: { settledAt: { not: null } } }
  }
}
