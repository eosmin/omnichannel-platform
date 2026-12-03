import { Injectable, type OnModuleDestroy } from '@nestjs/common'
import { OnEvent } from '@nestjs/event-emitter'

import { EventContextDelegated } from '@platform/core/database'
import { ShipmentLeftStatuses } from '@platform/core/domain'
import { Events, type ShipmentStatusChangedPayload } from '@platform/core/events'

import { OrderShipmentEffects } from './order-shipment-effects.service'

// A failure of the effects (a lock that timed out, a deadlock) is asked again a few times before a person is told
const RETRY_PAUSES_MS = [250, 1000, 3000] as const
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// Every move of a shipment, wherever it came from (a person in the api, or the worker through the bridge), reaches the order
// here (TDD_17 §4.9), after the shipment's own transaction committed: the carrier's word is recorded whatever the order does
// with it. A bridged event is heard by one api instance only; and the effects are derived from the state, so a lost event is
// healed by the next one of the same shipment.
@Injectable()
export class ShipmentEffectsListener implements OnModuleDestroy {
  // The effects in flight: a stop of the process waits for them (the shipment is committed, and the order must not be left
  // half-way by a restart that did not let them finish)
  private readonly pending = new Set<Promise<void>>()
  private closing = false
  // The end of the line of each store that has effects running or waiting
  private readonly lines = new Map<string, Promise<void>>()

  constructor(private readonly effects: OrderShipmentEffects) {}

  async onModuleDestroy(): Promise<void> {
    this.closing = true
    await Promise.allSettled([...this.pending])
  }

  @OnEvent(Events.SHIPMENT_STATUS_CHANGED)
  @EventContextDelegated(
    'OrderShipmentEffects.follow opens the context of the store for each step (the read, the write), so no transaction stays open during the retry sleeps'
  )
  onShipmentStatusChanged(payload: ShipmentStatusChangedPayload): Promise<void> {
    const work = this.follow(payload)
    this.pending.add(work)
    return work.finally(() => this.pending.delete(work))
  }

  private async follow(payload: ShipmentStatusChangedPayload): Promise<void> {
    const { storeId, shipmentId, actor, from, to } = payload
    const justLeft = !ShipmentLeftStatuses.includes(from) && ShipmentLeftStatuses.includes(to)
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.inLine(storeId, () => this.effects.follow(storeId, shipmentId, actor, justLeft))
        return
      } catch (error) {
        const pause = RETRY_PAUSES_MS[attempt]
        if (pause === undefined || this.closing) {
          await this.effects.reportFailure(storeId, shipmentId, actor, error)
          return
        }
        await wait(pause)
      }
    }
  }

  // One at a time per store, in this process: the stock issue takes a lock of the whole store, so many packages that leave at
  // once (a bulk mark) would each hold a database connection while waiting for it, until the pool and the transaction timeouts
  // give up. Other stores are not held. A pause before a retry is outside the line.
  private inLine(storeId: string, work: () => Promise<unknown>): Promise<void> {
    const turn = (this.lines.get(storeId) ?? Promise.resolve()).then(async () => {
      await work()
    })
    const end = turn
      .catch(() => undefined)
      .then(() => {
        if (this.lines.get(storeId) === end) this.lines.delete(storeId)
      })
    this.lines.set(storeId, end)
    return turn
  }
}
