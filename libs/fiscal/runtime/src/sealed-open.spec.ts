import { randomBytes } from 'node:crypto'

import type { PinoLogger } from 'nestjs-pino'

import { CredentialCipher, DecryptionError, DecryptionFailure } from '@platform/core/crypto'
import { SealedOpenLog, SealedValueKind } from '@platform/core/domain'

import { openSealed, resetSealedOpenLog, rethrowUnlessUnreadable } from './sealed-open'

// Step 7.3-S11a: what a sealed value that does not open writes in the log
describe('openSealed', () => {
  beforeEach(() => resetSealedOpenLog())
  const cipher = new CredentialCipher(randomBytes(32))
  const logger = () => {
    const error = jest.fn()
    return { error, logger: { error } as unknown as PinoLogger }
  }

  it('gives back what it opened and logs nothing', () => {
    const { error, logger: log } = logger()
    const sealed = cipher.seal({ a: 'b' }, 'aad-1')
    expect(
      openSealed(
        cipher,
        log,
        sealed,
        SealedValueKind.RECEIVER,
        { documentId: 'd1' },
        false,
        'aad-1'
      )
    ).toEqual({ a: 'b' })
    expect(error).not.toHaveBeenCalled()
  })

  it('opens a value of the previous key during a rotation, and says nothing', () => {
    const { error, logger: log } = logger()
    const previous = randomBytes(32)
    const rotated = new CredentialCipher(randomBytes(32), previous)
    const sealed = new CredentialCipher(previous).seal({ a: 'b' }, 'aad-1')
    expect(
      openSealed(
        rotated,
        log,
        sealed,
        SealedValueKind.RECEIVER,
        { documentId: 'd1' },
        false,
        'aad-1'
      )
    ).toEqual({
      a: 'b'
    })
    expect(error).not.toHaveBeenCalled()
  })

  it('logs the name, the cause as a code and the ids, and never the message or the bytes', () => {
    const { error, logger: log } = logger()
    const other = new CredentialCipher(randomBytes(32))
    const sealed = other.seal({ taxId: 'TAX-SECRET-77' })
    expect(() =>
      openSealed(
        cipher,
        log,
        sealed,
        SealedValueKind.RECEIVER,
        { documentId: 'd1' },
        false,
        'aad-1'
      )
    ).toThrow()
    expect(error).toHaveBeenCalledTimes(1)
    const calls = error.mock.calls as unknown as [Record<string, unknown>][]
    const fields = calls[0]?.[0] ?? {}
    expect(Object.keys(fields).sort()).toEqual(['documentId', 'errorName', 'failure', 'what'])
    expect(fields).toMatchObject({
      errorName: 'DecryptionError',
      failure: DecryptionFailure.KEY_MISMATCH,
      what: SealedValueKind.RECEIVER,
      documentId: 'd1'
    })
    expect(JSON.stringify(error.mock.calls)).not.toContain('TAX-SECRET')
  })

  it('says row_damaged for a value that is not a sealed one, and key_missing without a key', () => {
    const { error, logger: log } = logger()
    expect(() =>
      openSealed(
        cipher,
        log,
        Buffer.from([1, 2]),
        SealedValueKind.BUILT_PAYLOAD,
        {},
        false,
        'aad-1'
      )
    ).toThrow()
    expect(() =>
      openSealed(
        new CredentialCipher(Buffer.alloc(0)),
        log,
        cipher.seal({ a: 'b' }),
        SealedValueKind.ISSUER_CREDENTIALS,
        { organizationId: 'o1' },
        false,
        'aad-1'
      )
    ).toThrow()
    const calls = error.mock.calls as unknown as [{ failure: string }][]
    const failures = calls.map(call => call[0].failure)
    expect(failures).toEqual([DecryptionFailure.ROW_DAMAGED, DecryptionFailure.KEY_MISSING])
  })

  it('stays quiet for a read that only lists, and still throws', () => {
    const { error, logger: log } = logger()
    expect(() =>
      openSealed(cipher, log, Buffer.from([1, 2]), SealedValueKind.RECEIVER, {}, true, 'aad-1')
    ).toThrow()
    expect(error).not.toHaveBeenCalled()
  })
  it('logs the same value that does not open once per window, and again after it, and a value of another row at once', () => {
    const { error, logger: log } = logger()
    const other = new CredentialCipher(randomBytes(32))
    const sealed = other.seal({ a: 'b' })
    const now = jest.spyOn(Date, 'now')
    try {
      now.mockReturnValue(1_000_000)
      const open = (documentId: string) => () =>
        openSealed(cipher, log, sealed, SealedValueKind.RECEIVER, { documentId }, false, 'aad-1')
      // Every try still throws; only the line is limited
      expect(open('window-1')).toThrow()
      expect(open('window-1')).toThrow()
      expect(error).toHaveBeenCalledTimes(1)
      expect(open('window-2')).toThrow()
      expect(error).toHaveBeenCalledTimes(2)
      now.mockReturnValue(1_000_000 + SealedOpenLog.WINDOW_MS - 1)
      expect(open('window-1')).toThrow()
      expect(error).toHaveBeenCalledTimes(2)
      now.mockReturnValue(1_000_000 + SealedOpenLog.WINDOW_MS)
      expect(open('window-1')).toThrow()
      expect(error).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
    }
  })

  it('refuses to open a value of a bound kind without its data, and opens it with them (a reader that forgot them fails at once)', () => {
    const { logger: log } = logger()
    const bound = new CredentialCipher(randomBytes(32), undefined, { bindStored: true })
    const value = bound.seal({ a: 'b' }, 'aad-1')
    for (const kind of [
      SealedValueKind.CUSTOMER_DATA,
      SealedValueKind.ISSUER_CREDENTIALS,
      SealedValueKind.EXCLUDED_SELLER,
      SealedValueKind.RESPONSIBLE,
      SealedValueKind.RECEIVER,
      SealedValueKind.BUILT_PAYLOAD,
      SealedValueKind.VOID_EVENT
    ]) {
      expect(() => openSealed(bound, log, value, kind, {})).toThrow(/open it with its data/)
      expect(openSealed(bound, log, value, kind, {}, false, 'aad-1')).toEqual({ a: 'b' })
    }
  })

  // A reader that turns "cannot be opened" into "no value" must not turn the refusal of a reader with no data (a mistake of the code) into one
  it('lets a mistake of the code through and takes only a value that cannot be opened for no value', () => {
    const { logger: log } = logger()
    const bound = new CredentialCipher(randomBytes(32), undefined, { bindStored: true })
    const value = bound.seal({ a: 'b' }, 'aad-1')
    const read = (aad?: string): unknown => {
      try {
        return openSealed(
          bound,
          log,
          value,
          SealedValueKind.RECEIVER,
          { documentId: 'd1' },
          true,
          aad
        )
      } catch (error) {
        rethrowUnlessUnreadable(error)
        return null
      }
    }
    // The wrong data: a value that does not open, so no value
    expect(read('another-row')).toBeNull()
    // No data at all: the code is wrong, and it says so
    expect(() => read()).toThrow(/open it with its data/)
    expect(read('aad-1')).toEqual({ a: 'b' })
    expect(() => rethrowUnlessUnreadable(new DecryptionError('x'))).not.toThrow()
    expect(() => rethrowUnlessUnreadable(new TypeError('x'))).toThrow(TypeError)
  })
})
