import type { ReactElement } from 'react'

import { FiscalAnnexesPage } from '../../fiscal-annexes-page'
import { pageTitle } from '../../page-title'

export const generateMetadata = pageTitle('financeFiscalAnnexes')

export default function FinanceFiscalAnnexesPageRoute(): ReactElement {
  return <FiscalAnnexesPage />
}
