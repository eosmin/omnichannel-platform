import type { ReactElement } from 'react'

import { DsrSellerPage } from '../dsr-seller-page'
import { pageTitle } from '../page-title'

export const generateMetadata = pageTitle('financeDsrSeller')

export default function FinanceDsrSellerPageRoute(): ReactElement {
  return <DsrSellerPage />
}
