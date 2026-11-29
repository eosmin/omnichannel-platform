import { countSealsWithoutData, isScanned } from './sealed-aad'

const countOf = (source: string): number => countSealsWithoutData(source).code

describe('the ratchet of the seals without associated data', () => {
  it('counts a seal that passes no data, and not one that passes it', () => {
    expect(countOf('cipher.seal({ secret })')).toBe(1)
    expect(countOf('cipher.sealText(address)')).toBe(1)
    expect(countOf('cipher.seal({ secret }, sealedAad(P, store, id))')).toBe(0)
    expect(countOf('cipher.sealText(address, aad)')).toBe(0)
  })

  it('does not take the commas of a generic, an object, a nested call or a string for arguments', () => {
    expect(countOf('this.cipher.seal(this.safeJson(payload) as Record<string, unknown>)')).toBe(1)
    expect(countOf('cipher.seal({ a: 1, b: [1, 2] })')).toBe(1)
    expect(countOf("cipher.seal(build(a, b), 'x, y')")).toBe(0)
    expect(countOf('cipher.seal(\n  { secret },\n)')).toBe(1)
  })

  it('counts calls over several lines, and every one of them', () => {
    expect(countOf('a.seal({})\nb.seal(\n  x,\n  aad\n)\nc.sealText(t)\nd.seal({ y }, aad)')).toBe(
      2
    )
  })

  it('does not count what a comment says', () => {
    expect(countOf('// cipher.seal(x)\n/* cipher.seal(y) */\nconst a = 1')).toBe(0)
  })

  it('counts a call that passes the literal undefined as the data, and one through an element access', () => {
    expect(countOf('cipher.seal(x, undefined)')).toBe(1)
    expect(countOf("cipher['seal'](x)")).toBe(1)
    expect(countOf('cipher?.sealText(x, undefined)')).toBe(1)
    expect(countOf('cipher.seal(x, aad)')).toBe(0)
  })

  it('does not count a call that merely contains the word', () => {
    expect(countOf('ledger.unseal(x)\nsealed(x)\nthis.sealCommandSecret(x)')).toBe(0)
  })

  it('does not count a trailing comment, a string or a template that names the call, and still counts a real call after a glob', () => {
    expect(countOf('const a = 1 // x.seal(y)')).toBe(0)
    expect(countOf("const a = 'x.seal(y)'")).toBe(0)
    expect(countOf('const a = `x.seal(${y})`')).toBe(0)
    expect(countOf("const g = 'libs/*/src/**'\nthis.cipher.seal(secret)")).toBe(1)
  })

  it('scans the sources of apps and libs, and neither the specs nor the cipher itself', () => {
    expect(isScanned('apps/api/src/modules/x/y.service.ts')).toBe(true)
    expect(isScanned('libs/fiscal/runtime/src/a.ts')).toBe(true)
    expect(isScanned('apps/api/src/modules/x/y.service.spec.ts')).toBe(false)
    expect(isScanned('libs/core/crypto/src/credential-cipher.ts')).toBe(false)
    expect(isScanned('tests/api/x.spec.ts')).toBe(false)
    expect(isScanned('apps/web-e2e/support/database.ts')).toBe(false)
    expect(isScanned('libs/core/database/generated/client/x.ts')).toBe(false)
  })
})
