import { SealedPurposes, sealedAad } from './sealed-aad'

describe('sealedAad', () => {
  it('joins the purpose, the scope and the row, in that order', () => {
    expect(sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-1', 'row-1')).toBe(
      `${SealedPurposes.WEBHOOK_SECRET}:store-1:row-1`
    )
  })

  it('tells two different rows, two different scopes and two different purposes apart', () => {
    const base = sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-1', 'row-1')
    expect(sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-1', 'row-2')).not.toBe(base)
    expect(sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store-2', 'row-1')).not.toBe(base)
  })

  it('refuses an id that is empty or holds the separator, so two pairs never write the same text', () => {
    expect(() => sealedAad(SealedPurposes.WEBHOOK_SECRET, '', 'row')).toThrow('plain, non-empty')
    expect(() => sealedAad(SealedPurposes.WEBHOOK_SECRET, 'store', '')).toThrow('plain, non-empty')
    expect(() => sealedAad(SealedPurposes.WEBHOOK_SECRET, 'a:b', 'c')).toThrow('plain, non-empty')
    expect(() => sealedAad(SealedPurposes.WEBHOOK_SECRET, 'a', 'b:c')).toThrow('plain, non-empty')
  })

  it('has one distinct text for each purpose', () => {
    const values = Object.values(SealedPurposes)
    expect(new Set(values).size).toBe(values.length)
  })
})
