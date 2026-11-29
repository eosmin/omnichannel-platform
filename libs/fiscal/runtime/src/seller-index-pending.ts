// What the blind index of the sellers of an organization still has to do: the rows with no hash and the rows whose hash names another key than the
// current one. A pure `where` for the table of the purchases from an excluded subject, shared by the sweep that does it and by whoever must know
// whether the index is complete: it is a count by the name of the key, and nothing is opened.
export function sellerIndexPendingWhere(
  organizationId: string,
  keyId: string
): {
  organizationId: string
  OR: ({ sellerDocumentHash: null } | { NOT: { sellerDocumentHash: { startsWith: string } } })[]
} {
  return {
    organizationId,
    // A hash is `<key id>:<hex>`: the colon keeps the id of one key from being the start of another
    OR: [{ sellerDocumentHash: null }, { NOT: { sellerDocumentHash: { startsWith: `${keyId}:` } } }]
  }
}
