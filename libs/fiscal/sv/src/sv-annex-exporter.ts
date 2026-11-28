import type { FiscalAnnexExporter } from '@platform/fiscal/sdk'

import { svSalesAnnexes } from './sv-annexes'
import { excludedSubjectAnnex } from './sv-annexes-excluded-subject'
import { purchasesAnnex } from './sv-annexes-purchases'
import { SvAnnexIds } from './sv-constants'

// All the annexes of the return of El Salvador: the sales ones are made from the documents the authority accepted, the one of purchases
// from the receipts of the purchases, the one of purchases from excluded subjects from their own record
export const svAnnexes: FiscalAnnexExporter = {
  ids: [...svSalesAnnexes.ids, SvAnnexIds.PURCHASES, SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES],
  build: svSalesAnnexes.build,
  purchaseIds: [SvAnnexIds.PURCHASES],
  buildPurchases(id, period, purchases) {
    return id === SvAnnexIds.PURCHASES ? purchasesAnnex(period, purchases) : null
  },
  excludedSubjectIds: [SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES],
  buildExcludedSubjectPurchases(id, period, purchases) {
    return id === SvAnnexIds.EXCLUDED_SUBJECT_PURCHASES
      ? excludedSubjectAnnex(period, purchases)
      : null
  }
}
