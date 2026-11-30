import { z } from 'zod'

import { CarrierFeeLimits } from './carrier-fee-rules'
import { CarrierChargeModel } from './carrier-guide-constants'
import { SurplusLimits } from './cod-surplus'
import { CLOCK_TIME_PATTERN } from './settings-constants'
import { CarrierConnectionLimits, CarrierId, LabelFormat } from './shipping-constants'
import { ShippingPayer } from './status-enums'
import { singleLineText } from './validation'

// What a client sends to connect a carrier and to edit a connection (TDD_17 §6). The plugin checks its own
// credentials; the platform bounds their size and checks everything it stores itself. The body never carries a
// `storeId`: the store is the one TenantGuard resolved.

const MAX_CREDENTIALS_BYTES = 8 * 1024

// A value that fits once written as JSON and holds no NUL character in a key or a text: Postgres refuses it, and that would
// be a 500 where the answer is a 400
// Depth is bounded first: a body nested tens of thousands of levels deep would overflow the stack of the walk and of
// JSON.stringify, and that is a 400 here and not a 500 there
const MAX_DEPTH = 8
function hasNul(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true
  if (typeof value === 'string') return value.includes('\u0000')
  if (Array.isArray(value)) return value.some(inner => hasNul(inner, depth + 1))
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(
      ([key, inner]) => key.includes('\u0000') || hasNul(inner, depth + 1)
    )
  }
  return false
}

const boundedRecord = z
  .record(z.string(), z.unknown())
  .refine(
    value =>
      !hasNul(value) &&
      new TextEncoder().encode(JSON.stringify(value)).length <= MAX_CREDENTIALS_BYTES,
    { message: 'too large, too deep, or it holds a NUL character' }
  )

const feeCents = z.number().int().min(0).max(CarrierConnectionLimits.MAX_FEE_CENTS)
// The commission of the carrier as basis points, and its rate per service as cents: whole numbers, so no fraction of a cent is ever kept
const commissionBps = z.number().int().min(0).max(CarrierFeeLimits.MAX_COMMISSION_BPS)
const serviceRatesCents = z
  .record(
    z.string().regex(CarrierFeeLimits.RATE_CODE_PATTERN),
    z.number().int().min(0).max(CarrierFeeLimits.MAX_RATE_CENTS)
  )
  .refine(rates => Object.keys(rates).length <= CarrierFeeLimits.MAX_RATE_SERVICES, {
    message: 'too many services'
  })
const clockTime = z.string().regex(CLOCK_TIME_PATTERN)

// The settings both calls take. Every one is optional: a connection made without them keeps the column defaults.
const settings = {
  defaultServiceCode: z
    .string()
    .trim()
    .min(1)
    .max(CarrierConnectionLimits.SERVICE_CODE_MAX_LENGTH)
    .optional(),
  defaultShippingPayer: z.enum(ShippingPayer).optional(),
  labelFormat: z.enum(Object.values(LabelFormat) as [string, ...string[]]).optional(),
  pickupEnabled: z.boolean().optional(),
  pickupDays: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  pickupCutoffTime: clockTime.nullable().optional(),
  autoPickup: z.boolean().optional(),
  autoPickupTime: clockTime.nullable().optional(),
  pickupReminderMinutes: z
    .number()
    .int()
    .min(0)
    .max(CarrierConnectionLimits.MAX_REMINDER_MINUTES)
    .optional(),
  pollIntervalMinutes: z
    .number()
    .int()
    .min(1)
    .max(CarrierConnectionLimits.MAX_POLL_MINUTES)
    .nullable()
    .optional(),
  maxDeliveryAttempts: z
    .number()
    .int()
    .min(1)
    .max(CarrierConnectionLimits.MAX_DELIVERY_ATTEMPTS)
    .optional(),
  defaultShippingFeeCents: feeCents.nullable().optional(),
  minShippingFeeCents: feeCents.nullable().optional(),
  maxShippingFeeCents: feeCents.nullable().optional(),
  remittanceDeductsFee: z.boolean().optional(),
  // What a line of a remittance may report over what its guide was expected to bring before the surplus is held out of the books until a person decides it
  // (TDD_18 §4.2 E5b). 0 holds any surplus. Moves money in the books: it is agreed with the fees and needs the permission to move money
  surplusCapCents: z.number().int().min(0).max(SurplusLimits.MAX_CAP_CENTS).optional(),
  // How the carrier charges the business for its guides: it decides the entry of the books (TDD_18 §4.2, E4). Needs the permission to agree fees
  chargeModel: z.enum(Object.values(CarrierChargeModel) as [string, ...string[]]).optional(),
  // What the carrier keeps of the cash it collects (TDD_17 §4.15). Null clears it. Which of them a carrier takes is the plugin's declaration
  commissionBps: commissionBps.nullable().optional(),
  serviceRatesCents: serviceRatesCents.nullable().optional(),
  // The default connection of the store, the one the create-guide dialog and the order drawer preselect
  isDefault: z.boolean().optional()
}

// min <= default <= max where they are set (the CHECK of the table says the same: a value that fails it must be a
// 400 here and not a 500 there). Returns the message of the first problem, or null.
export function shippingFeeRangeProblem(fees: {
  defaultShippingFeeCents?: number | null
  minShippingFeeCents?: number | null
  maxShippingFeeCents?: number | null
}): string | null {
  const { defaultShippingFeeCents: fee, minShippingFeeCents: min, maxShippingFeeCents: max } = fees
  if (min != null && max != null && min > max) return 'the minimum fee is above the maximum'
  if (min != null && fee != null && min > fee) return 'the default fee is below the minimum'
  if (fee != null && max != null && fee > max) return 'the default fee is above the maximum'
  return null
}

// Pickup rules the table checks (chk_carrier_connections_*), by the same names
export function pickupRulesProblem(rules: {
  pickupEnabled?: boolean
  pickupDays?: readonly number[]
  autoPickup?: boolean
  autoPickupTime?: string | null
}): string | null {
  if (rules.pickupEnabled === true && rules.pickupDays?.length === 0) {
    return 'a connection that takes pickups needs at least one day'
  }
  if (rules.autoPickup === true && rules.pickupEnabled === false) {
    return 'automatic pickups need pickups enabled'
  }
  if (rules.autoPickup === true && rules.autoPickupTime === null) {
    return 'automatic pickups need a time'
  }
  return null
}

function refineSettings(
  value: Partial<{
    defaultShippingFeeCents: number | null
    minShippingFeeCents: number | null
    maxShippingFeeCents: number | null
    pickupDays: number[]
    pickupEnabled: boolean
    autoPickup: boolean
    autoPickupTime: string | null
  }>,
  context: z.RefinementCtx
): void {
  const problem = shippingFeeRangeProblem(value) ?? pickupRulesProblem(value)
  if (problem !== null) context.addIssue({ code: 'custom', message: problem })
  if (
    value.pickupDays !== undefined &&
    new Set(value.pickupDays).size !== value.pickupDays.length
  ) {
    context.addIssue({ code: 'custom', path: ['pickupDays'], message: 'a day is listed twice' })
  }
}

export const connectCarrierSchema = z
  .strictObject({
    carrierId: z.enum(Object.values(CarrierId) as [string, ...string[]]),
    // Whatever the plugin needs: an API key, or the name, phone and prefix of a courier with `CarrierCapability.INTERNAL_GUIDE`
    credentials: boundedRecord,
    // The name in the list; the one the plugin gives the account when this is absent
    displayName: singleLineText(CarrierConnectionLimits.DISPLAY_NAME_MAX_LENGTH, 1).optional(),
    ...settings
  })
  .superRefine(refineSettings)
export type ConnectCarrierBody = z.output<typeof connectCarrierSchema>

// One service of the connection: its label may be renamed and it may be switched off. The code is the carrier's own
// and never changes here.
export const carrierServiceEditSchema = z.strictObject({
  code: z.string().trim().min(1).max(CarrierConnectionLimits.SERVICE_CODE_MAX_LENGTH),
  label: singleLineText(CarrierConnectionLimits.SERVICE_LABEL_MAX_LENGTH, 1).optional(),
  active: z.boolean().optional()
})

export const updateCarrierSchema = z
  .strictObject({
    displayName: singleLineText(CarrierConnectionLimits.DISPLAY_NAME_MAX_LENGTH, 1).optional(),
    // New credentials: checked with the carrier again and sealed. The old ones stay when it refuses.
    credentials: boundedRecord.optional(),
    services: z
      .array(carrierServiceEditSchema)
      .max(CarrierConnectionLimits.MAX_SERVICES)
      .optional(),
    ...settings
  })
  .superRefine(refineSettings)
export type UpdateCarrierBody = z.output<typeof updateCarrierSchema>
