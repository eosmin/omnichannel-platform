import {
  countOpensWithoutData,
  countOpensWithoutRefuse,
  countSealsWithoutData,
  isScanned
} from './sealed-aad'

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

const opensOf = (source: string): number => countOpensWithoutData(source).code

describe('the ratchet of the opens without associated data', () => {
  it('counts a reader that passes no data, and not one that passes it', () => {
    expect(opensOf('cipher.openRotating(row.sellerEncrypted)')).toBe(1)
    expect(opensOf('this.cipher.openRotating(row.sellerEncrypted).credentials')).toBe(1)
    expect(opensOf('cipher.openTextRotating(sealed)')).toBe(1)
    expect(opensOf('cipher.openText(sealed)')).toBe(1)
    expect(opensOf('cipher.openRotating(row.sellerEncrypted, sellerAad(org, row.id))')).toBe(0)
    expect(opensOf('cipher.openTextRotating(sealed, aad)')).toBe(0)
    expect(opensOf('cipher.openText(sealed, aad)')).toBe(0)
  })

  it('counts the open of the dependencies of an export and of a cipher, and not another open', () => {
    expect(opensOf('deps.open(purchase.sellerEncrypted)')).toBe(1)
    expect(opensOf('this.deps.open(document.receiverEncrypted)')).toBe(1)
    expect(opensOf('this.cipher.open(sealed)')).toBe(1)
    expect(opensOf('deps.open(sealed, aad)')).toBe(0)
    expect(opensOf("window.open('https://x.test')")).toBe(0)
    expect(opensOf('fs.open(path)')).toBe(0)
  })

  it('counts the fiscal helpers by the place of their data', () => {
    expect(opensOf('this.openCredentials(doc.builtPayloadEncrypted, kind, ref)')).toBe(1)
    expect(opensOf('this.openCredentials(issuer.credentialsEncrypted, kind, ref, aad)')).toBe(0)
    expect(opensOf('openSealed(cipher, logger, sealed, kind, ref)')).toBe(1)
    expect(opensOf('openSealed(cipher, logger, sealed, kind, ref, false)')).toBe(1)
    expect(opensOf('openSealed(cipher, logger, sealed, kind, ref, false, aad)')).toBe(0)
  })

  it('counts a reader that passes the literal undefined as the data, and one through an element access', () => {
    expect(opensOf('cipher.openRotating(x, undefined)')).toBe(1)
    expect(opensOf("cipher['openRotating'](x)")).toBe(1)
    expect(opensOf('cipher?.openRotating(x)')).toBe(1)
    expect(opensOf('openSealed(c, l, s, k, r, false, undefined)')).toBe(1)
  })

  it('counts a wrapper that drops the data, which is how an export hides its reader', () => {
    expect(
      opensOf('const deps = { open: sealed => this.cipher.openRotating(sealed).credentials }')
    ).toBe(1)
    expect(
      opensOf('const deps = { open: (s, aad) => this.cipher.openRotating(s, aad).credentials }')
    ).toBe(0)
  })

  it('does not count what a comment, a string or a similar name says, nor a spread that may carry the data', () => {
    expect(opensOf('// cipher.openRotating(x)\n/* deps.open(y) */')).toBe(0)
    expect(opensOf("const a = 'cipher.openRotating(x)'")).toBe(0)
    expect(opensOf('this.reopenRotating(x)\nopened(x)\nthis.openCredentialsLater(x)')).toBe(0)
    expect(opensOf('cipher.openRotating(...args)')).toBe(0)
  })

  it('counts every one of several calls, over several lines', () => {
    expect(opensOf('a.openRotating(\n  x\n)\nb.openRotating(y, aad)\nc.openText(z)')).toBe(2)
  })

  it('sees through a non-null, a parenthesis and a cast on the receiver, and counts null and void 0 as no data', () => {
    expect(opensOf('this.cipher!.open(x)')).toBe(1)
    expect(opensOf('(this.cipher as Cipher).open(x)')).toBe(1)
    expect(opensOf('cipher.openText(sealed, null)')).toBe(1)
    expect(opensOf('cipher.openText(sealed, void 0)')).toBe(1)
    expect(opensOf('cipher.openText(sealed, undefined as string | undefined)')).toBe(1)
    expect(countOf('cipher.seal(x, null)')).toBe(1)
  })

  it('counts a function taken out of the cipher and called bare', () => {
    expect(opensOf('const { openRotating } = cipher\nopenRotating(row.sellerEncrypted)')).toBe(1)
    expect(opensOf('openRotating(row.sellerEncrypted, aad)')).toBe(0)
  })

  it('counts the raw decrypt of the cipher without its data, and a receiver named crypto or encryptor', () => {
    expect(opensOf('decrypt(sealed, key)')).toBe(1)
    expect(opensOf('decrypt(sealed, key, aad)')).toBe(0)
    expect(opensOf('decrypt(sealed, key, undefined)')).toBe(1)
    expect(opensOf('decryptRotating(sealed, key, previous)')).toBe(1)
    expect(opensOf('decryptRotating(sealed, key, previous, aad)')).toBe(0)
    expect(opensOf('this.crypto.open(row.receiverEncrypted)')).toBe(1)
    expect(opensOf('encryptor.open(row.receiverEncrypted)')).toBe(1)
    expect(opensOf('this.fileCipher.open(row.receiverEncrypted, aad)')).toBe(0)
  })
})

describe('the ratchet of the opens that do not refuse format 1 (Step 7.3-S18, PR 4)', () => {
  const refusals = (source: string): number => countOpensWithoutRefuse(source).code

  it('counts a reader that passes no options, a literal, the accepting constant or a variable, and not the refusing constant', () => {
    expect(refusals('cipher.openRotating(sealed, aad, REFUSE_FORMAT_1)')).toBe(0)
    expect(refusals('this.cipher.openRotating(sealed, aad)')).toBe(1)
    expect(refusals('cipher.openRotating(sealed, aad, ACCEPT_FORMAT_1)')).toBe(1)
    expect(refusals("cipher.openRotating(sealed, aad, { legacy: 'refuse' })")).toBe(1)
    expect(refusals('cipher.openRotating(sealed, aad, options)')).toBe(1)
    expect(refusals('cipher.openTextRotating(sealed, aad)')).toBe(1)
    expect(refusals('cipher.openTextRotating(sealed, aad, REFUSE_FORMAT_1)')).toBe(0)
    expect(refusals('cipher.openText(sealed, aad)')).toBe(1)
    expect(refusals('cipher.open(sealed, aad)')).toBe(1)
    expect(refusals('cipher.open(sealed, aad, REFUSE_FORMAT_1)')).toBe(0)
    expect(refusals('decrypt(payload, key, aad)')).toBe(1)
    expect(refusals('decrypt(payload, key, aad, REFUSE_FORMAT_1)')).toBe(0)
  })

  it('counts the intake helper that takes no options, whatever it is given', () => {
    expect(refusals('decryptRotating(sealed, key, previous, aad)')).toBe(1)
  })

  it('counts a reader that passes the refusing constant in the wrong place', () => {
    expect(refusals('cipher.openRotating(sealed, REFUSE_FORMAT_1)')).toBe(1)
  })

  it('does not count the dependency of an export, the fiscal helper, a window open, nor what a comment says', () => {
    expect(refusals('deps.open(sealed, aad)')).toBe(0)
    expect(refusals('openSealed(cipher, logger, sealed, kind, ref, false, aad)')).toBe(0)
    expect(refusals('request.open("PUT", url)')).toBe(0)
    expect(refusals('// cipher.openRotating(sealed, aad)')).toBe(0)
    expect(refusals('const text = "cipher.openRotating(sealed, aad)"')).toBe(0)
  })

  it('does not count a spread that could carry the options, and counts every call of several', () => {
    expect(refusals('cipher.openRotating(...args)')).toBe(0)
    expect(
      refusals(`
        cipher.openRotating(a, aadA)
        cipher.openRotating(b, aadB, REFUSE_FORMAT_1)
        cipher.openTextRotating(c, aadC)
      `)
    ).toBe(2)
  })
})
