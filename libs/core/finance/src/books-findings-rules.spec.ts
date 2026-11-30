import { carrierReceivableDifferences } from './books-findings-rules'

describe('carrierReceivableDifferences', () => {
  it('says nothing when the ledger and the open guides agree', () => {
    expect(
      carrierReceivableDifferences(
        [{ connectionId: 'c1', cents: 5000n }],
        [{ connectionId: 'c1', cents: 5000n }]
      )
    ).toEqual([])
  })

  it('names the signed difference: the ledger above the open guides is positive', () => {
    expect(
      carrierReceivableDifferences(
        [{ connectionId: 'c1', cents: 5300n }],
        [{ connectionId: 'c1', cents: 5000n }]
      )
    ).toEqual([{ connectionId: 'c1', ledgerCents: 5300n, openCents: 5000n, differenceCents: 300n }])
  })

  it('finds a carrier that only one side knows', () => {
    const found = carrierReceivableDifferences(
      [{ connectionId: 'books', cents: -200n }],
      [{ connectionId: 'guides', cents: 700n }]
    )
    expect(found).toEqual([
      { connectionId: 'books', ledgerCents: -200n, openCents: 0n, differenceCents: -200n },
      { connectionId: 'guides', ledgerCents: 0n, openCents: 700n, differenceCents: -700n }
    ])
  })

  it('adds the rows of one carrier that come split', () => {
    expect(
      carrierReceivableDifferences(
        [
          { connectionId: 'c1', cents: 1000n },
          { connectionId: 'c1', cents: 500n }
        ],
        [{ connectionId: 'c1', cents: 1500n }]
      )
    ).toEqual([])
  })

  it('lists the carriers in a stable order', () => {
    const found = carrierReceivableDifferences(
      [
        { connectionId: 'b', cents: 1n },
        { connectionId: 'a', cents: 1n }
      ],
      []
    )
    expect(found.map(row => row.connectionId)).toEqual(['a', 'b'])
  })
})
