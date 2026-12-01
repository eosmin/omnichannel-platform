import { channelCredentialsAad, CredentialCipher, REFUSE_FORMAT_1 } from '@platform/core/crypto'
import { ChannelConnectionStatus, RemoteChannelApiLimits } from '@platform/core/domain'
import { ErrorCodes } from '@platform/core/errors'
import { ChannelDisconnectedReasons, Events } from '@platform/core/events'

import { PluginChannelConnectionsService } from './plugin-channel-connections.service'

jest.mock('@platform/core/database', () => ({
  ...jest.requireActual<object>('@platform/core/database'),
  lockStoreForWrite: jest.fn().mockResolvedValue(undefined),
  lockStoreScope: jest.fn().mockResolvedValue(undefined)
}))

// `expect.objectContaining` is typed `any`: said once, as what it is
const like = (value: object): object => expect.objectContaining(value) as object

const STORE = '00000000-0000-4000-8000-000000000001'
const OTHER_STORE = '00000000-0000-4000-8000-000000000002'
const INSTALLATION = '00000000-0000-4000-8000-0000000000a1'
const OTHER_INSTALLATION = '00000000-0000-4000-8000-0000000000a2'
const ROW = '00000000-0000-4000-8000-0000000000c1'
const PLUGIN = 'acme-chat'
const caller = { installationId: INSTALLATION, pluginId: PLUGIN, storeId: STORE }
const actor = {
  userId: `plugin:${INSTALLATION}`,
  storeId: STORE,
  pluginInstallationId: INSTALLATION
}
const body = { displayName: 'Main line' }

interface Tx {
  $queryRaw: jest.Mock
  pluginInstallation: { findFirst: jest.Mock }
  channelConnection: {
    findUnique: jest.Mock
    findFirst: jest.Mock
    count: jest.Mock
    create: jest.Mock
    update: jest.Mock
    updateMany: jest.Mock
  }
}

function build(): {
  service: PluginChannelConnectionsService
  tx: Tx
  publish: jest.Mock
  log: jest.Mock
  seal: jest.Mock
} {
  const tx: Tx = {
    // The resolver of the holder of an account (rls_resolve_channel_connection): nobody by default
    $queryRaw: jest.fn().mockResolvedValue([]),
    pluginInstallation: { findFirst: jest.fn().mockResolvedValue({ id: INSTALLATION }) },
    channelConnection: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: ROW }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 })
    }
  }
  const publish = jest.fn()
  const log = jest.fn()
  const seal = jest.fn((..._args: unknown[]) => Buffer.from('sealed-empty'))
  const service = new PluginChannelConnectionsService(
    { transaction: (work: (tx: Tx) => unknown) => work(tx) } as never,
    { sealBindable: seal } as never,
    { log } as never,
    { publish } as never
  )
  return { service, tx, publish, log, seal }
}

// The columns bound by the switch (SEALED_BINDING_ENABLED, Step 7.3-S18): the real cipher, to see the bytes that are written
describe('PluginChannelConnectionsService.put, the switch of the binding', () => {
  const KEY = Buffer.alloc(32, 9)
  const buildWith = (bindStored: boolean) => {
    const base = build()
    const service = new PluginChannelConnectionsService(
      { transaction: (work: (tx: Tx) => unknown) => work(base.tx) } as never,
      new CredentialCipher(KEY, undefined, { bindStored }),
      { log: base.log } as never,
      { publish: base.publish } as never
    )
    return { service, tx: base.tx }
  }
  const writtenCredentials = (tx: Tx): Uint8Array => {
    const call = tx.channelConnection.create.mock.calls[0] as [
      { data: { id: string; credentials: Uint8Array } }
    ]
    return call[0].data.credentials
  }

  it('writes the empty credentials bound to the row when the switch is on', async () => {
    const { service, tx } = buildWith(true)
    await service.put(caller, 'acct-1', body, actor)
    const credentials = writtenCredentials(tx)
    const id = (tx.channelConnection.create.mock.calls[0] as [{ data: { id: string } }])[0].data.id
    expect(credentials[0]).toBe(2)
    expect(new CredentialCipher(KEY).open(credentials, channelCredentialsAad(STORE, id))).toEqual(
      {}
    )
    expect(() => new CredentialCipher(KEY).open(credentials)).toThrow()
  })

  it('writes them bound (format 2) when the switch is off too: the switch no longer decides it', async () => {
    const { service, tx } = buildWith(false)
    await service.put(caller, 'acct-1', body, actor)
    const credentials = writtenCredentials(tx)
    expect(credentials[0]).toBe(2)
    const id = (tx.channelConnection.create.mock.calls[0] as [{ data: { id: string } }])[0].data.id
    expect(
      new CredentialCipher(KEY).open(credentials, channelCredentialsAad(STORE, id), REFUSE_FORMAT_1)
    ).toEqual({})
    expect(() =>
      new CredentialCipher(KEY).open(credentials, channelCredentialsAad(STORE, 'other'))
    ).toThrow()
  })
})

describe('PluginChannelConnectionsService.put', () => {
  it('creates the connection of the installation, with empty credentials, and says it is new', async () => {
    const { service, tx, publish, log, seal } = build()

    await expect(
      service.put(caller, 'acct-1', { ...body, metadata: { a: 1 } }, actor)
    ).resolves.toBe(true)

    // The empty credentials are sealed against the very id that the row is made with
    const created = tx.channelConnection.create.mock.calls[0] as [{ data: { id: string } }]
    expect(typeof created[0].data.id).toBe('string')
    expect(seal).toHaveBeenCalledWith({}, channelCredentialsAad(STORE, created[0].data.id))

    expect(tx.channelConnection.create).toHaveBeenCalledWith({
      data: like({
        storeId: STORE,
        pluginId: PLUGIN,
        connectionId: 'acct-1',
        installationId: INSTALLATION,
        displayName: 'Main line',
        status: ChannelConnectionStatus.ACTIVE,
        credentials: Buffer.from('sealed-empty'),
        metadata: { a: 1 }
      }),
      select: { id: true }
    })
    expect(publish).toHaveBeenCalledWith(tx, Events.CHANNEL_CONNECTED, {
      storeId: STORE,
      channelConnectionId: ROW,
      pluginId: PLUGIN
    })
    // A plugin is the system in the audit log, with its installation in the metadata
    expect(log).toHaveBeenCalledWith(
      like({
        actor: { system: true },
        storeId: STORE,
        resourceId: ROW,
        metadata: { pluginId: PLUGIN, pluginInstallationId: INSTALLATION }
      })
    )
  })

  it('reads the installation again inside the transaction, bound to the store, the plugin and its channel type', async () => {
    const { service, tx } = build()
    await service.put(caller, 'acct-1', body, actor)
    expect(tx.pluginInstallation.findFirst).toHaveBeenCalledWith({
      where: like({ id: INSTALLATION, storeId: STORE, pluginId: PLUGIN }),
      select: { id: true }
    })
  })

  it('refuses with 401 when the installation was revoked a moment ago, and writes nothing', async () => {
    const { service, tx } = build()
    tx.pluginInstallation.findFirst.mockResolvedValue(null)
    await expect(service.put(caller, 'acct-1', body, actor)).rejects.toMatchObject({
      code: ErrorCodes.PLUGIN_API_KEY_INVALID
    })
    expect(tx.channelConnection.create).not.toHaveBeenCalled()
  })

  it('updates the name and the data of its own live connection (200) and fires no connected event', async () => {
    const { service, tx, publish, log, seal } = build()
    tx.channelConnection.findUnique.mockResolvedValue({
      id: ROW,
      storeId: STORE,
      installationId: INSTALLATION,
      status: ChannelConnectionStatus.ACTIVE
    })
    await expect(service.put(caller, 'acct-1', body, actor)).resolves.toBe(false)
    // A live connection keeps its credentials: nothing is sealed again
    expect(seal).not.toHaveBeenCalled()
    expect(tx.channelConnection.update).toHaveBeenCalledWith({
      where: { id: ROW },
      data: { displayName: 'Main line' }
    })
    expect(publish).not.toHaveBeenCalled()
    expect(tx.channelConnection.count).not.toHaveBeenCalled()
    // Nothing was connected, so the audit log says nothing: a plugin that keeps its name up to date does not fill it
    expect(log).not.toHaveBeenCalled()
  })

  it('does not take a connection that is in ERROR out of it by writing its name', async () => {
    const { service, tx } = build()
    tx.channelConnection.findUnique.mockResolvedValue({
      id: ROW,
      storeId: STORE,
      installationId: INSTALLATION,
      status: ChannelConnectionStatus.ERROR
    })
    await service.put(caller, 'acct-1', body, actor)
    const data = (tx.channelConnection.update.mock.calls[0] as [{ data: object }])[0].data
    expect(data).not.toHaveProperty('status')
  })

  it('reactivates a disconnected connection of this store (200) and says it connected', async () => {
    const { service, tx, publish, log, seal } = build()
    tx.channelConnection.findUnique.mockResolvedValue({
      id: ROW,
      storeId: STORE,
      installationId: OTHER_INSTALLATION,
      status: ChannelConnectionStatus.DISCONNECTED
    })
    await expect(service.put(caller, 'acct-1', body, actor)).resolves.toBe(false)
    // Sealed against the row that exists, not against a new one
    expect(seal).toHaveBeenCalledWith({}, channelCredentialsAad(STORE, ROW))
    expect(tx.channelConnection.update).toHaveBeenCalledWith({
      where: { id: ROW },
      data: like({
        status: ChannelConnectionStatus.ACTIVE,
        installationId: INSTALLATION,
        lastError: null
      })
    })
    expect(publish).toHaveBeenCalledWith(tx, Events.CHANNEL_CONNECTED, expect.any(Object))
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('answers 409 when the account is linked to another store, whatever its state, and writes nothing', async () => {
    for (const status of [ChannelConnectionStatus.ACTIVE, ChannelConnectionStatus.DISCONNECTED]) {
      const { service, tx } = build()
      tx.channelConnection.findUnique.mockResolvedValue({
        id: ROW,
        storeId: OTHER_STORE,
        installationId: OTHER_INSTALLATION,
        status
      })
      await expect(service.put(caller, 'acct-1', body, actor)).rejects.toMatchObject({
        code: ErrorCodes.RESOURCE_CONFLICT
      })
      expect(tx.channelConnection.update).not.toHaveBeenCalled()
      expect(tx.channelConnection.create).not.toHaveBeenCalled()
    }
  })

  it('answers 409 for a live connection of this store that hangs from another installation, and never names whose', async () => {
    const { service, tx } = build()
    tx.channelConnection.findUnique.mockResolvedValue({
      id: ROW,
      storeId: STORE,
      installationId: OTHER_INSTALLATION,
      status: ChannelConnectionStatus.ACTIVE
    })
    const failure = await service
      .put(caller, 'acct-1', body, actor)
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: ErrorCodes.RESOURCE_CONFLICT })
    expect(JSON.stringify(failure)).not.toContain(OTHER_INSTALLATION)
    expect(tx.channelConnection.update).not.toHaveBeenCalled()
  })

  it('counts the connections that are not disconnected, and refuses the 21st with 409', async () => {
    const { service, tx } = build()
    tx.channelConnection.count.mockResolvedValue(RemoteChannelApiLimits.MAX_ACTIVE_CONNECTIONS)
    await expect(service.put(caller, 'acct-21', body, actor)).rejects.toMatchObject({
      code: ErrorCodes.RESOURCE_CONFLICT
    })
    expect(tx.channelConnection.count).toHaveBeenCalledWith({
      where: { installationId: INSTALLATION, status: { not: ChannelConnectionStatus.DISCONNECTED } }
    })
    expect(tx.channelConnection.create).not.toHaveBeenCalled()
  })

  it('takes the 20th', async () => {
    const { service, tx } = build()
    tx.channelConnection.count.mockResolvedValue(RemoteChannelApiLimits.MAX_ACTIVE_CONNECTIONS - 1)
    await expect(service.put(caller, 'acct-20', body, actor)).resolves.toBe(true)
  })

  it('refuses to reactivate past the limit too', async () => {
    const { service, tx } = build()
    tx.channelConnection.findUnique.mockResolvedValue({
      id: ROW,
      storeId: STORE,
      installationId: INSTALLATION,
      status: ChannelConnectionStatus.DISCONNECTED
    })
    tx.channelConnection.count.mockResolvedValue(RemoteChannelApiLimits.MAX_ACTIVE_CONNECTIONS)
    await expect(service.put(caller, 'acct-1', body, actor)).rejects.toMatchObject({
      code: ErrorCodes.RESOURCE_CONFLICT
    })
    expect(tx.channelConnection.update).not.toHaveBeenCalled()
  })

  it('runs again after losing the race for a new account to another store, and then conflicts', async () => {
    const { service, tx } = build()
    tx.channelConnection.create.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' })
    )
    tx.channelConnection.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: ROW,
      storeId: OTHER_STORE,
      installationId: OTHER_INSTALLATION,
      status: ChannelConnectionStatus.ACTIVE
    })
    await expect(service.put(caller, 'acct-1', body, actor)).rejects.toMatchObject({
      code: ErrorCodes.RESOURCE_CONFLICT
    })
    expect(tx.channelConnection.findUnique).toHaveBeenCalledTimes(2)
  })

  it('lets any other failure through without a second try', async () => {
    const { service, tx } = build()
    tx.channelConnection.create.mockRejectedValue(new Error('the database is down'))
    await expect(service.put(caller, 'acct-1', body, actor)).rejects.toThrow('the database is down')
    expect(tx.channelConnection.create).toHaveBeenCalledTimes(1)
  })
})

describe('PluginChannelConnectionsService.put, with row security on', () => {
  it('answers 409 when the account is held by another store whose row this transaction cannot read', async () => {
    const { service, tx } = build()
    // Row security hides the row of the other store; the resolver still says who holds the account
    tx.channelConnection.findUnique.mockResolvedValue(null)
    tx.$queryRaw.mockResolvedValue([
      {
        id: ROW,
        store_id: OTHER_STORE,
        status: ChannelConnectionStatus.ACTIVE,
        installation_status: 'active',
        plugin_status: 'approved'
      }
    ])
    await expect(service.put(caller, 'acct-1', body, actor)).rejects.toMatchObject({
      code: ErrorCodes.RESOURCE_CONFLICT
    })
    expect(tx.channelConnection.create).not.toHaveBeenCalled()
  })

  it('does not take the answer of the resolver for a conflict when the account is its own store', async () => {
    const { service, tx } = build()
    tx.$queryRaw.mockResolvedValue([
      {
        id: ROW,
        store_id: STORE,
        status: ChannelConnectionStatus.ACTIVE,
        installation_status: 'active',
        plugin_status: 'approved'
      }
    ])
    await expect(service.put(caller, 'acct-1', body, actor)).resolves.toBe(true)
  })
})

describe('PluginChannelConnectionsService.disconnect', () => {
  it('looks for the connection by plugin, account, store AND installation: a connection of another installation is a 404', async () => {
    const { service, tx, publish } = build()
    await expect(service.disconnect(caller, 'acct-1', actor)).rejects.toMatchObject({
      code: ErrorCodes.CHANNEL_CONNECTION_NOT_FOUND
    })
    expect(tx.channelConnection.findFirst).toHaveBeenCalledWith({
      where: {
        pluginId: PLUGIN,
        connectionId: 'acct-1',
        storeId: STORE,
        installationId: INSTALLATION
      },
      select: { id: true, status: true }
    })
    expect(tx.channelConnection.updateMany).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('sets it DISCONNECTED, empties the credentials, keeps the row and says so', async () => {
    const { service, tx, publish, log, seal } = build()
    tx.channelConnection.findFirst.mockResolvedValue({
      id: ROW,
      status: ChannelConnectionStatus.ACTIVE
    })
    await service.disconnect(caller, 'acct-1', actor)
    expect(seal).toHaveBeenCalledWith({}, channelCredentialsAad(STORE, ROW))
    expect(tx.channelConnection.updateMany).toHaveBeenCalledWith({
      where: { id: ROW, storeId: STORE, status: { not: ChannelConnectionStatus.DISCONNECTED } },
      data: {
        status: ChannelConnectionStatus.DISCONNECTED,
        credentials: Buffer.from('sealed-empty'),
        lastError: null
      }
    })
    expect(publish).toHaveBeenCalledWith(tx, Events.CHANNEL_DISCONNECTED, {
      storeId: STORE,
      channelConnectionId: ROW,
      pluginId: PLUGIN,
      reason: ChannelDisconnectedReasons.USER
    })
    expect(log).toHaveBeenCalledWith(like({ resourceId: ROW, actor: { system: true } }))
  })

  it('is quiet for a connection that already was disconnected: no event, no audit entry', async () => {
    const { service, tx, publish, log } = build()
    tx.channelConnection.findFirst.mockResolvedValue({
      id: ROW,
      status: ChannelConnectionStatus.DISCONNECTED
    })
    tx.channelConnection.updateMany.mockResolvedValue({ count: 0 })
    await expect(service.disconnect(caller, 'acct-1', actor)).resolves.toBeUndefined()
    expect(publish).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })
})
