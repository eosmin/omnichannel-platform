import type { ShipmentStatusChangedPayload } from '@platform/core/events'

import type { OrderShipmentEffects } from './order-shipment-effects.service'
import { ShipmentEffectsListener } from './shipment-effects.listener'

const eventOf = (storeId: string, shipmentId: string): ShipmentStatusChangedPayload =>
  ({
    storeId,
    shipmentId,
    from: 'label_created',
    to: 'picked_up',
    actor: { type: 'user', id: 'user-1' }
  }) as ShipmentStatusChangedPayload

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

// Effects that finish only when the test says so, to see which ones are running at once
function build() {
  const running: string[] = []
  const started: string[] = []
  const reported: string[] = []
  const finish = new Map<string, (error?: Error) => void>()
  const effects = {
    follow: (_storeId: string, shipmentId: string) => {
      started.push(shipmentId)
      running.push(shipmentId)
      return new Promise<void>((resolve, reject) => {
        finish.set(shipmentId, error => {
          running.splice(running.indexOf(shipmentId), 1)
          if (error === undefined) resolve()
          else reject(error)
        })
      })
    },
    reportFailure: (_storeId: string, shipmentId: string) => {
      reported.push(shipmentId)
      return Promise.resolve()
    }
  }
  const listener = new ShipmentEffectsListener(effects as unknown as OrderShipmentEffects)
  return { listener, running, started, finish, reported }
}

describe('ShipmentEffectsListener', () => {
  // Many packages marked at once (a bulk action) must not pile up transactions waiting for the stock lock of the store
  it('follows the shipments of one store one at a time, in the order they were heard', async () => {
    const { listener, running, started, finish } = build()
    const all = ['a', 'b', 'c'].map(id => listener.onShipmentStatusChanged(eventOf('s1', id)))
    await tick()
    expect(running).toEqual(['a'])
    finish.get('a')?.()
    await tick()
    expect(running).toEqual(['b'])
    finish.get('b')?.()
    await tick()
    finish.get('c')?.()
    await Promise.all(all)
    expect(started).toEqual(['a', 'b', 'c'])
  })

  it('keeps in line one heard after an earlier one has finished', async () => {
    const { listener, running, finish } = build()
    const all = ['a', 'b'].map(id => listener.onShipmentStatusChanged(eventOf('s1', id)))
    await tick()
    finish.get('a')?.()
    await tick()
    all.push(listener.onShipmentStatusChanged(eventOf('s1', 'c')))
    await tick()
    expect(running).toEqual(['b'])
    finish.get('b')?.()
    await tick()
    finish.get('c')?.()
    await Promise.all(all)
  })

  it('does not make one store wait for another', async () => {
    const { listener, running, finish } = build()
    const all = [
      listener.onShipmentStatusChanged(eventOf('s1', 'a')),
      listener.onShipmentStatusChanged(eventOf('s2', 'b'))
    ]
    await tick()
    expect(running).toEqual(['a', 'b'])
    finish.get('a')?.()
    finish.get('b')?.()
    await Promise.all(all)
  })

  // One that fails is asked again without holding the line while it waits, and none of the others is lost
  it('lets the next one run while a failed one waits to be asked again, and loses none', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    try {
      const { listener, started, finish, reported } = build()
      const all = ['a', 'b'].map(id => listener.onShipmentStatusChanged(eventOf('s1', id)))
      await tick()
      finish.get('a')?.(new Error('lock timeout'))
      await tick()
      expect(started).toEqual(['a', 'b'])
      finish.get('b')?.()
      for (const pause of [250, 1000, 3000]) {
        await jest.advanceTimersByTimeAsync(pause)
        await tick()
        finish.get('a')?.(new Error('lock timeout'))
        await tick()
      }
      await Promise.all(all)
      expect(started).toEqual(['a', 'b', 'a', 'a', 'a'])
      expect(reported).toEqual(['a'])
    } finally {
      jest.useRealTimers()
    }
  })

  it('a stop of the process waits for the ones still in line', async () => {
    const { listener, started, finish } = build()
    void listener.onShipmentStatusChanged(eventOf('s1', 'a'))
    void listener.onShipmentStatusChanged(eventOf('s1', 'b'))
    let stopped = false
    const stop = listener.onModuleDestroy().then(() => {
      stopped = true
    })
    await tick()
    finish.get('a')?.()
    await tick()
    expect(stopped).toBe(false)
    finish.get('b')?.()
    await stop
    expect(started).toEqual(['a', 'b'])
  })
})
