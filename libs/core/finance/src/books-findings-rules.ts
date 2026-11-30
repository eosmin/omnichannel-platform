// The pure rules of the read-only checks of the books (4B.8b-2c, TDD_18 §5.1 and §6.1). Nothing here writes: a check only counts
// what disagrees, and a person decides what to do.

export interface CarrierAmount {
  connectionId: string
  cents: bigint
}

export interface CarrierReceivableDifference {
  connectionId: string
  // What the books say the carrier owes (debits less credits of the receivable account, by carrier)
  ledgerCents: bigint
  // What the open cash-on-delivery guides say it owes (expected less what the remittances cleared)
  openCents: bigint
  // Ledger less guides: positive when the books claim more than the guides justify
  differenceCents: bigint
}

const total = (rows: readonly CarrierAmount[]): Map<string, bigint> => {
  const sums = new Map<string, bigint>()
  for (const row of rows) sums.set(row.connectionId, (sums.get(row.connectionId) ?? 0n) + row.cents)
  return sums
}

// The carriers whose receivable in the books is not what their open guides add up to. A carrier only one side knows is compared with zero.
export function carrierReceivableDifferences(
  ledger: readonly CarrierAmount[],
  open: readonly CarrierAmount[]
): CarrierReceivableDifference[] {
  const ledgerBy = total(ledger)
  const openBy = total(open)
  const ids = [...new Set([...ledgerBy.keys(), ...openBy.keys()])].sort()
  const found: CarrierReceivableDifference[] = []
  for (const connectionId of ids) {
    const ledgerCents = ledgerBy.get(connectionId) ?? 0n
    const openCents = openBy.get(connectionId) ?? 0n
    if (ledgerCents !== openCents) {
      found.push({ connectionId, ledgerCents, openCents, differenceCents: ledgerCents - openCents })
    }
  }
  return found
}
