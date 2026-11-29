import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import {
  CarrierCapability,
  type CarrierCapabilityType,
  CarrierId,
  type CarrierIdType,
  CarrierWebhookTrust
} from '@platform/core/domain'
import {
  type CarrierPlugin,
  PluginTypes,
  ShipmentCreationModes,
  type ShipmentCreationMode
} from '@platform/plugins/sdk'

import { type ConnectFieldSnapshot, snapshotConnectFields } from './connect-manifest'
import {
  assertMethodsForCapabilities,
  contractViolation,
  pluginAlreadyRegistered,
  pluginNotFound,
  printable,
  snapshotCapabilities
} from './contract-rules'
import { type FeeSettingsSnapshot, NO_FEE_SETTINGS, snapshotFeeSettings } from './fee-manifest'

const METHODS_BY_CAPABILITY = [
  [CarrierCapability.INTERNAL_GUIDE, 'buildLabelLayout'],
  [CarrierCapability.CANCEL_SHIPMENT, 'cancelShipment'],
  [CarrierCapability.FETCH_STATUS, 'fetchStatus'],
  [CarrierCapability.WEBHOOK_STATUS, 'handleWebhook'],
  [CarrierCapability.WEBHOOK_STATUS, 'validateWebhookSignature'],
  [CarrierCapability.PICKUP_REQUEST, 'requestPickup'],
  [CarrierCapability.PICKUP_MODIFY, 'modifyPickup'],
  [CarrierCapability.PICKUP_CANCEL, 'cancelPickup'],
  [CarrierCapability.REQUIRES_LOCATION_IDS, 'lookupLocations']
] as const

// A plugin declares exactly one way of making guides and implements the method that goes with it:
// the capability, the mode and the method must agree
const CREATION: Record<
  ShipmentCreationMode,
  {
    capability: (typeof CarrierCapability)[keyof typeof CarrierCapability]
    method: 'createShipment' | 'createShipmentsWithPickup' | null
  }
> = {
  [ShipmentCreationModes.STANDALONE]: {
    capability: CarrierCapability.CREATE_SHIPMENT,
    method: 'createShipment'
  },
  [ShipmentCreationModes.PICKUP_BOUND]: {
    capability: CarrierCapability.PICKUP_BOUND_GUIDES,
    method: 'createShipmentsWithPickup'
  },
  [ShipmentCreationModes.INTERNAL]: {
    capability: CarrierCapability.INTERNAL_GUIDE,
    method: null
  }
}

// What every carrier does, whatever it declares
const REQUIRED_METHODS = [
  'connect',
  'disconnect',
  'healthCheck',
  'serviceCatalog',
  'statusCatalog'
] as const

// A lowercase host name of two or more labels: no scheme, port, path, wildcard or credentials
const TRACKING_HOST_PATTERN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/

const CARRIER_IDS: ReadonlySet<string> = new Set(Object.values(CarrierId))

// The carrier plugins of this process, keyed by the id of the carrier
@Injectable()
export class CarrierRegistry {
  // The capabilities are a copy taken when the carrier passed its contract
  private readonly plugins = new Map<
    CarrierIdType,
    {
      plugin: CarrierPlugin
      capabilities: ReadonlySet<CarrierCapabilityType>
      // The form of the connection as it was when the carrier passed its contract: what a page draws, never the live object
      connectFields: readonly ConnectFieldSnapshot[]
      // The commission and the rates per service it declared, as they were then
      feeSettings: FeeSettingsSnapshot
    }
  >()

  constructor(private readonly logger: PinoLogger) {
    // Not @InjectPinoLogger(name): see ProcessorSupport
    this.logger.setContext(CarrierRegistry.name)
  }

  register(plugin: CarrierPlugin): void {
    // Read once, as the channel registry does
    const id = plugin.id
    const capabilities = snapshotCapabilities(plugin.capabilities)
    const { connectFields, feeSettings } = this.validateContract(plugin, id, capabilities)
    if (this.plugins.has(id)) throw pluginAlreadyRegistered('Carrier', id)
    this.plugins.set(id, {
      plugin,
      capabilities: new Set(capabilities),
      connectFields,
      feeSettings
    })
    this.logger.info({ pluginId: id, version: plugin.version }, 'carrier registered')
  }

  get(carrierId: string): CarrierPlugin {
    const plugin = this.find(carrierId)
    if (!plugin) throw pluginNotFound('Carrier', carrierId)
    return plugin
  }

  // Whether the id is one the platform defines for a carrier, loaded in this process or not
  knows(id: string): boolean {
    return CARRIER_IDS.has(id)
  }

  find(carrierId: string): CarrierPlugin | undefined {
    return CARRIER_IDS.has(carrierId)
      ? this.plugins.get(carrierId as CarrierIdType)?.plugin
      : undefined
  }

  // The connect fields the carrier declared, copied when it registered; none for a carrier that declares none
  connectFieldsOf(carrierId: string): readonly ConnectFieldSnapshot[] {
    return CARRIER_IDS.has(carrierId)
      ? (this.plugins.get(carrierId as CarrierIdType)?.connectFields ?? [])
      : []
  }

  // The commission and the rates per service the carrier declared, copied when it registered; nothing for a carrier that declares none
  feeSettingsOf(carrierId: string): FeeSettingsSnapshot {
    return CARRIER_IDS.has(carrierId)
      ? (this.plugins.get(carrierId as CarrierIdType)?.feeSettings ?? NO_FEE_SETTINGS)
      : NO_FEE_SETTINGS
  }

  list(): CarrierPlugin[] {
    return [...this.plugins.values()].map(entry => entry.plugin)
  }

  hasCapability(carrierId: string, capability: CarrierPlugin['capabilities'][number]): boolean {
    return CARRIER_IDS.has(carrierId)
      ? (this.plugins.get(carrierId as CarrierIdType)?.capabilities.has(capability) ?? false)
      : false
  }

  private validateContract(
    plugin: CarrierPlugin,
    id: string,
    capabilities: readonly CarrierCapabilityType[]
  ): { connectFields: readonly ConnectFieldSnapshot[]; feeSettings: FeeSettingsSnapshot } {
    if (plugin.type !== PluginTypes.CARRIER) {
      throw contractViolation(`Carrier ${printable(id)} is not a carrier plugin`)
    }
    for (const method of REQUIRED_METHODS) {
      if (typeof plugin[method] !== 'function') {
        throw contractViolation(`Carrier ${printable(id)} does not implement ${method}`)
      }
    }
    if (!CARRIER_IDS.has(id)) {
      throw contractViolation(`Carrier id ${printable(id)} is not a known CarrierId`)
    }
    assertMethodsForCapabilities(id, capabilities, plugin, METHODS_BY_CAPABILITY)
    // The form of the connection is drawn from this declaration, so it is held to the same shape as a channel's
    const connectFields =
      plugin.connectFields === undefined
        ? []
        : snapshotConnectFields(plugin.connectFields, id, 'declares invalid connect fields')
    const feeSettings =
      plugin.feeSettings === undefined
        ? NO_FEE_SETTINGS
        : snapshotFeeSettings(plugin.feeSettings, id)
    // A shared secret proves less than a signature: the worker confirms DELIVERED and RETURNED with the carrier before it applies
    // them (TDD_17 §4.9), so a plugin that declares one must be able to be asked
    if (plugin.webhookTrust !== undefined) {
      if (!Object.values<string>(CarrierWebhookTrust).includes(plugin.webhookTrust)) {
        throw contractViolation(`Carrier ${printable(id)} has an unknown webhookTrust`)
      }
      if (
        plugin.webhookTrust === CarrierWebhookTrust.SHARED_SECRET &&
        !capabilities.includes(CarrierCapability.FETCH_STATUS)
      ) {
        throw contractViolation(
          `Carrier ${printable(id)} trusts a shared secret but does not declare ${CarrierCapability.FETCH_STATUS}`
        )
      }
    }
    // The tracking link goes to customers: what a plugin declares as a host is held to a plain host name
    if (
      plugin.trackingHosts !== undefined &&
      !(
        Array.isArray(plugin.trackingHosts) &&
        plugin.trackingHosts.every(
          (host: unknown) => typeof host === 'string' && TRACKING_HOST_PATTERN.test(host)
        )
      )
    ) {
      throw contractViolation(`Carrier ${printable(id)} declares invalid trackingHosts`)
    }
    if (
      plugin.maxBatchSize !== undefined &&
      !(Number.isInteger(plugin.maxBatchSize) && plugin.maxBatchSize > 0)
    ) {
      throw contractViolation(`Carrier ${printable(id)} has an invalid maxBatchSize`)
    }
    if (
      plugin.maxConcurrency !== undefined &&
      !(Number.isInteger(plugin.maxConcurrency) && plugin.maxConcurrency > 0)
    ) {
      throw contractViolation(`Carrier ${printable(id)} has an invalid maxConcurrency`)
    }

    if (!Object.hasOwn(CREATION, plugin.shipmentCreation)) {
      throw contractViolation(`Carrier ${printable(id)} has an unknown creation mode`)
    }
    const mode = CREATION[plugin.shipmentCreation]
    if (!capabilities.includes(mode.capability)) {
      throw contractViolation(
        `Carrier ${printable(id)} creates guides as ${plugin.shipmentCreation} but does not declare ${mode.capability}`
      )
    }
    // The way back is asked for with `createShipment` and a `kind`: a carrier that cannot make a standalone guide has no return leg
    if (
      capabilities.includes(CarrierCapability.RETURN_SHIPMENT) &&
      plugin.shipmentCreation !== ShipmentCreationModes.STANDALONE
    ) {
      throw contractViolation(
        `Carrier ${printable(id)} declares ${CarrierCapability.RETURN_SHIPMENT} but does not create standalone guides`
      )
    }
    // The other creation capabilities would be promises with no method behind them
    for (const other of Object.values(CREATION)) {
      if (other !== mode && capabilities.includes(other.capability)) {
        throw contractViolation(
          `Carrier ${printable(id)} creates guides as ${plugin.shipmentCreation} but declares ${other.capability}`
        )
      }
    }
    for (const method of ['createShipment', 'createShipmentsWithPickup'] as const) {
      const implemented = typeof plugin[method] === 'function'
      if (implemented !== (method === mode.method)) {
        throw contractViolation(
          `Carrier ${printable(id)} creates guides as ${plugin.shipmentCreation}, so it ${
            method === mode.method ? 'must' : 'must not'
          } implement ${method}`
        )
      }
    }
    return { connectFields, feeSettings }
  }
}
