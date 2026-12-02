import { randomBytes } from 'node:crypto'

import { CredentialCipher } from './credential-cipher'
import {
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_TEXT,
  credentialsKeyDecision,
  CredentialsKeyVerdicts,
  CREDENTIALS_KEY_CHECK_LABEL,
  CREDENTIALS_KEY_CHECK_TEXT,
  rememberedKeyState
} from './credentials-key-check'

describe('credentialsKeyDecision', () => {
  it('takes the first key it sees as the one, and says to remember it', () => {
    expect(credentialsKeyDecision({ remembered: null, current: 'a' })).toEqual({
      verdict: CredentialsKeyVerdicts.FIRST_SEEN,
      remember: { current: 'a' }
    })
  })

  it('is satisfied with the same key, and remembers nothing', () => {
    expect(credentialsKeyDecision({ remembered: 'a', current: 'a' })).toEqual({
      verdict: CredentialsKeyVerdicts.SAME
    })
  })

  it('takes a remembered key that is the previous one for a rotation, and remembers the new one', () => {
    expect(credentialsKeyDecision({ remembered: 'old', current: 'new', previous: 'old' })).toEqual({
      verdict: CredentialsKeyVerdicts.ROTATED,
      remember: { current: 'new', before: 'old' }
    })
  })

  it('accepts, and remembers nothing, the key from before the last rotation when it comes back alone (a rotation rolled back)', () => {
    expect(
      credentialsKeyDecision({ remembered: 'new', rememberedBefore: 'old', current: 'old' })
    ).toEqual({ verdict: CredentialsKeyVerdicts.ROLLED_BACK })
    // but not a key that is neither of the two
    expect(
      credentialsKeyDecision({ remembered: 'new', rememberedBefore: 'old', current: 'other' })
    ).toEqual({ verdict: CredentialsKeyVerdicts.MISMATCH })
  })

  it.each([
    ['another key and no rotation', { remembered: 'x', current: 'y' }],
    [
      'another key that is not the previous one either',
      { remembered: 'x', current: 'y', previous: 'z' }
    ]
  ])('says mismatch for %s, and remembers nothing', (_name, input) => {
    expect(credentialsKeyDecision(input)).toEqual({ verdict: CredentialsKeyVerdicts.MISMATCH })
  })
})

describe('the fingerprints that the check compares', () => {
  const current = randomBytes(32)
  const previous = randomBytes(32)
  const of = (cipher: CredentialCipher): string =>
    cipher.fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)

  it('is the same for the same key and different for another one', () => {
    expect(of(new CredentialCipher(current))).toBe(of(new CredentialCipher(current)))
    expect(of(new CredentialCipher(current))).not.toBe(of(new CredentialCipher(previous)))
  })

  it('gives for the previous key the very fingerprint that the previous key gave as the current one, and none without a rotation', () => {
    const rotating = new CredentialCipher(current, previous)
    expect(
      rotating.previousFingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)
    ).toBe(of(new CredentialCipher(previous)))
    expect(
      new CredentialCipher(current).previousFingerprint(
        CREDENTIALS_KEY_CHECK_LABEL,
        CREDENTIALS_KEY_CHECK_TEXT
      )
    ).toBeUndefined()
  })

  it('tells a rotation from a wrong key end to end', () => {
    const remembered = of(new CredentialCipher(previous))
    const rotating = new CredentialCipher(current, previous)
    expect(
      credentialsKeyDecision({
        remembered,
        current: of(rotating),
        previous: rotating.previousFingerprint(
          CREDENTIALS_KEY_CHECK_LABEL,
          CREDENTIALS_KEY_CHECK_TEXT
        )
      }).verdict
    ).toBe(CredentialsKeyVerdicts.ROTATED)
    expect(
      credentialsKeyDecision({ remembered, current: of(new CredentialCipher(randomBytes(32))) })
        .verdict
    ).toBe(CredentialsKeyVerdicts.MISMATCH)
  })
})

describe('What the memory of the key says to a command', () => {
  const key = randomBytes(32)
  const old = randomBytes(32)
  const cipher = new CredentialCipher(key, old)
  const printOf = (of: Buffer): string =>
    new CredentialCipher(of).fingerprint(CREDENTIALS_KEY_CHECK_LABEL, CREDENTIALS_KEY_CHECK_TEXT)

  it.each([
    ['current', printOf(key)],
    ['previous', printOf(old)],
    ['other', printOf(randomBytes(32))],
    ['none', null]
  ])('is %s', async (state, remembered) => {
    const asked: string[] = []
    const read = (name: string): Promise<string | null> => {
      asked.push(name)
      return Promise.resolve(remembered)
    }

    expect(await rememberedKeyState(cipher, read, 'p:check')).toBe(state)
    expect(asked).toEqual(['p:check'])
  })
})
