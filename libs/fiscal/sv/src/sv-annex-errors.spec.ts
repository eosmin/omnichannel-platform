import { FiscalAnnexRefusals } from '@platform/core/domain'

import { SvAnnexErrors } from './sv-constants'

// The screen has words for the codes of the core only, so the codes that the provider throws for the purchases are the ones of the core, not
// a copy: a code that drifts would reach the screen as a refusal told in general terms
describe('the annex errors of the provider', () => {
  const OF_CORE = [
    [SvAnnexErrors.PURCHASE_DOCUMENT, FiscalAnnexRefusals.PURCHASE_DOCUMENT_INVALID],
    [SvAnnexErrors.PURCHASE_SUPPLIER, FiscalAnnexRefusals.PURCHASE_SUPPLIER_INVALID],
    [SvAnnexErrors.PURCHASE_AMOUNTS, FiscalAnnexRefusals.PURCHASE_AMOUNTS_INVALID],
    [SvAnnexErrors.EXCLUDED_SELLER, FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_INVALID],
    [SvAnnexErrors.EXCLUDED_DOCUMENT, FiscalAnnexRefusals.EXCLUDED_SUBJECT_DOCUMENT_INVALID],
    [SvAnnexErrors.EXCLUDED_AMOUNTS, FiscalAnnexRefusals.EXCLUDED_SUBJECT_AMOUNTS_INVALID],
    [
      SvAnnexErrors.EXCLUDED_CLASSIFICATION,
      FiscalAnnexRefusals.EXCLUDED_SUBJECT_CLASSIFICATION_INVALID
    ]
  ] as const

  it('uses the code of the core for every refusal of the purchases', () => {
    for (const [own, core] of OF_CORE) expect(own).toBe(core)
  })

  it('leaves out of the core only the codes of the documents of the month, which are not about purchases', () => {
    const core: readonly string[] = Object.values(FiscalAnnexRefusals)
    const outside = Object.values(SvAnnexErrors).filter(code => !core.includes(code))
    expect(outside.sort()).toEqual([SvAnnexErrors.UNREADABLE, SvAnnexErrors.UNSEALED].sort())
  })
})
