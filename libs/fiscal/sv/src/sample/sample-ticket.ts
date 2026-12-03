import {
  FiscalDocumentKind,
  FiscalEnvironment,
  FiscalOperationCondition,
  TaxTreatment
} from '@platform/core/domain'
import type { FiscalLine, FiscalRepresentation } from '@platform/fiscal/sdk'

import { buildDocument } from '../sv-build'
import { SvProviderDataKeys } from '../sv-constants'
import { representDocument } from '../sv-representation'

// A sample of the invoice that goes inside the parcel, to try on a receipt printer: how it fits the paper and whether its code can be read.
// Every datum is made up, the document is of the test environment (it says on the paper that it has no legal value) and nothing is read from
// a database or sent anywhere.

// Each item is 2 x $11.30 and the shipping $5.65, with 13 % of tax inside the prices
const ITEM = { totalCents: 2260, taxCents: 260 }
const SHIPPING = { totalCents: 565, taxCents: 65 }

const item = (description: string): FiscalLine => ({
  description,
  quantity: 2,
  unitPriceCents: 1130,
  taxRateBps: 1300,
  taxCents: ITEM.taxCents,
  totalCents: ITEM.totalCents,
  taxTreatment: TaxTreatment.TAXED
})

export function sampleRepresentation(items: number, at: Date): FiscalRepresentation {
  const built = buildDocument({
    kind: FiscalDocumentKind.SALE,
    credited: null,
    sequenceNumber: 1,
    correlative: 1,
    documentUuid: '00000000-0000-4000-8000-000000000000',
    issuedAt: at.toISOString(),
    orderNumber: 'SAMPLE-1',
    currency: 'USD',
    issuer: {
      legalName: 'Tienda de Muestra S.A. de C.V.',
      taxId: '0000-000000-000-0',
      registrationId: '000000-0',
      address: { department: '06', municipality: '23', district: '01', complement: 'Calle 1' },
      activityCode: '47119',
      establishmentCode: 'M001',
      establishmentType: '02',
      pointOfSaleCode: 'P001',
      phone: '0000-0000',
      email: 'muestra@example.test',
      environment: FiscalEnvironment.SANDBOX
    },
    receiver: {
      name: null,
      taxId: null,
      registrationId: null,
      address: null,
      email: null,
      phone: null,
      taxpayerType: null,
      economicActivity: null,
      documentType: null
    },
    lines: Array.from({ length: items }, (_, index) =>
      item(
        index === 0
          ? 'Producto de muestra con un nombre largo para ver cómo se parte en el papel (talla M, azul marino)'
          : `Producto de muestra ${index + 1}`
      )
    ),
    shippingCents: SHIPPING.totalCents,
    shippingTaxCents: SHIPPING.taxCents,
    discountCents: 0,
    totalCents: items * ITEM.totalCents + SHIPPING.totalCents,
    taxCents: items * ITEM.taxCents + SHIPPING.taxCents,
    pricesIncludeTax: true,
    payments: [],
    condition: FiscalOperationCondition.IMMEDIATE
  })
  const representation = representDocument({
    documentType: built.documentType,
    externalNumber: null,
    providerData: { [SvProviderDataKeys.RECEPTION_SEAL]: 'SELLO-DE-MUESTRA' },
    payload: built.payload
  })
  if (representation === null) throw new Error('the sample document could not be drawn')
  return representation
}
