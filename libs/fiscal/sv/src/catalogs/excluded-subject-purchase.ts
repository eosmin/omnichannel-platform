import { SvExcludedSubject, SvPurchaseClassification } from '../sv-constants'

// The coded fields of a purchase from an excluded subject and the words the authority gives each code, from the Manual de Anexos del Formulario
// de IVA F-07 v14, Anexo VII (compras a sujetos excluidos, casilla 66), p.27-30: the kind of document of the seller (column A), the kind of
// operation (I), the classification (J), the sector (K) and the kind of cost or expense (L). Data only: which combinations are valid (J with K
// with L, p.30) is checked by the provider when the purchase is written, so no table of rules is copied to a screen.

export const SELLER_DOCUMENT_TYPES = [
  { code: SvExcludedSubject.SELLER_NIT, name: 'NIT' },
  { code: SvExcludedSubject.SELLER_DUI, name: 'DUI' },
  { code: SvExcludedSubject.SELLER_OTHER, name: 'Otro documento' }
] as const

// Column I. The code 2 is written "No Gravada" in the list of p.28 and "No gravada o exenta" in the table of p.30: the list is followed
export const PURCHASE_OPERATION_TYPES = [
  { code: SvExcludedSubject.OPERATION_TYPES[0], name: 'Gravada' },
  { code: SvExcludedSubject.OPERATION_TYPES[1], name: 'No Gravada' },
  { code: SvExcludedSubject.OPERATION_TYPES[2], name: 'Excluido o no Constituye Renta' },
  { code: SvExcludedSubject.OPERATION_TYPES[3], name: 'Mixta' }
] as const

export const PURCHASE_CLASSES = [
  { code: SvPurchaseClassification.COST, name: 'Costo' },
  { code: SvPurchaseClassification.EXPENSE, name: 'Gasto' }
] as const

export const PURCHASE_SECTORS = [
  { code: SvPurchaseClassification.SECTORS[0], name: 'Industria' },
  { code: SvPurchaseClassification.SECTORS[1], name: 'Comercio' },
  { code: SvPurchaseClassification.SECTORS[2], name: 'Agropecuaria' },
  { code: SvPurchaseClassification.SECTORS[3], name: 'Servicios, Profesiones, Artes y Oficios' }
] as const

export const PURCHASE_COST_TYPES = [
  { code: SvPurchaseClassification.EXPENSE_TYPES[0], name: 'Gastos de Venta sin Donación' },
  {
    code: SvPurchaseClassification.EXPENSE_TYPES[1],
    name: 'Gastos de Administración sin Donación'
  },
  { code: SvPurchaseClassification.EXPENSE_TYPES[2], name: 'Gastos Financieros sin Donación' },
  {
    code: SvPurchaseClassification.COST_TYPES_INDUSTRY[0],
    name: 'Costo Artículos Producidos/Comprados Importaciones/Internaciones'
  },
  {
    code: SvPurchaseClassification.COST_TYPES_INDUSTRY[1],
    name: 'Costo Artículos Producidos/Comprados Interno'
  },
  {
    code: SvPurchaseClassification.COST_TYPES_INDUSTRY[2],
    name: 'Costos Indirectos de Fabricación'
  },
  { code: SvPurchaseClassification.COST_TYPES_INDUSTRY[3], name: 'Mano de obra' }
] as const
