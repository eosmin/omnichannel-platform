// The order of a fiscal document the test made from a sale: the column is null only for the invoice of an excluded subject, which these tests
// do not make, so a null here is a broken fixture and says so
export function orderOf(document: { orderId: string | null }): string {
  if (document.orderId === null) throw new Error('the document of this fixture has no order')
  return document.orderId
}
