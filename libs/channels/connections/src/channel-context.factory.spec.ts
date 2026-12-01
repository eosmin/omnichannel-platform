import { channelCredentialsAad, CredentialCipher } from '@platform/core/crypto'
import { ErrorCodes } from '@platform/core/errors'
import { PluginError } from '@platform/plugins/sdk'

import { ChannelContextFactory, CredentialsUnreadableError } from './channel-context.factory'

const sealer = new CredentialCipher(Buffer.alloc(32, 1))
const reader = new CredentialCipher(Buffer.alloc(32, 2))

const rowSealedWith = (cipher: CredentialCipher, credentials: Record<string, unknown>) => ({
  id: 'row-1',
  storeId: 'store-1',
  pluginId: 'plugin-1',
  connectionId: 'acct-1',
  status: 'active',
  // Bound to its store and its row, as every writer of the column does (Step 7.3-S18)
  credentials: cipher.seal(credentials, channelCredentialsAad('store-1', 'row-1')),
  metadata: {}
})

describe('ChannelContextFactory', () => {
  it('opens the credentials sealed with its own key', () => {
    const context = new ChannelContextFactory(sealer).contextFor(
      rowSealedWith(sealer, { token: 't' })
    )

    expect(context.credentials).toEqual({ token: 't' })
    expect(context.storeId).toBe('store-1')
  })

  it('refuses credentials sealed with another key as unreadable, saying nothing of the cipher', () => {
    const factory = new ChannelContextFactory(reader)

    let thrown: unknown
    try {
      factory.contextFor(rowSealedWith(sealer, { token: 'secret-token' }))
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(CredentialsUnreadableError)
    // A plugin error, retried like any other and given up on the last attempt (a worker with another
    // key for a while must not lose the messages)
    expect(thrown).toBeInstanceOf(PluginError)
    expect(thrown).toMatchObject({
      code: ErrorCodes.CHANNEL_CREDENTIALS_INVALID,
      retryable: true
    })
    expect(String((thrown as Error).message)).not.toMatch(/decrypt|key|secret-token/)
  })

  it('refuses a row that is not credentials at all', () => {
    const factory = new ChannelContextFactory(sealer)
    const row = { ...rowSealedWith(sealer, {}), credentials: new Uint8Array([1, 2, 3]) }

    expect(() => factory.contextFor(row)).toThrow(CredentialsUnreadableError)
  })

  it('opens credentials sealed with the previous key while a rotation is on, and not without it', () => {
    const rotated = new CredentialCipher(Buffer.alloc(32, 2), Buffer.alloc(32, 1))
    const row = rowSealedWith(sealer, { token: 'old-key' })

    expect(new ChannelContextFactory(rotated).contextFor(row).credentials).toEqual({
      token: 'old-key'
    })
    expect(() => new ChannelContextFactory(reader).contextFor(row)).toThrow(
      CredentialsUnreadableError
    )
  })

  describe('the binding of the credentials to their row (Step 7.3-S18)', () => {
    const factory = new ChannelContextFactory(sealer)

    it('refuses credentials sealed before the binding (format 1): the column holds none any more (PR 4)', () => {
      const row = { ...rowSealedWith(sealer, {}), credentials: sealer.seal({ token: 'old' }) }
      expect(() => factory.contextFor(row)).toThrow(CredentialsUnreadableError)
    })

    it('does not open credentials copied to another row of the same store, or to a row of another store', () => {
      const bound = rowSealedWith(sealer, { token: 't' })
      expect(() => factory.contextFor({ ...bound, id: 'row-2' })).toThrow(
        CredentialsUnreadableError
      )
      expect(() => factory.contextFor({ ...bound, storeId: 'store-2' })).toThrow(
        CredentialsUnreadableError
      )
    })

    it('binds to the id of the row and not to the id of the account at the provider', () => {
      const bound = rowSealedWith(sealer, { token: 't' })
      expect(factory.contextFor({ ...bound, connectionId: 'another-account' }).credentials).toEqual(
        {
          token: 't'
        }
      )
    })

    it('gives a copy of the credentials in hand as a stored read would: through JSON', () => {
      const held = { token: 'held', at: new Date(0), gone: undefined }
      const context = factory.contextOf({
        storeId: 'store-1',
        connectionId: 'acct-1',
        credentials: held,
        metadata: {}
      })
      expect(context.credentials).toEqual({ token: 'held', at: '1970-01-01T00:00:00.000Z' })
      expect(context.credentials).not.toBe(held)
    })

    it('gives the context of credentials that are in hand, without opening anything', () => {
      const context = factory.contextOf({
        storeId: 'store-1',
        connectionId: 'acct-1',
        credentials: { token: 'held' },
        metadata: 'not an object'
      })
      expect(context).toEqual({
        storeId: 'store-1',
        connectionId: 'acct-1',
        credentials: { token: 'held' },
        metadata: {}
      })
    })
  })
})
