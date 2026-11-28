import type { ReactElement } from 'react'

import { ExcludedSubjectPage } from '../../excluded-subject-page'
import { pageTitle } from '../../page-title'

export const generateMetadata = pageTitle('financeExcludedSubjectPurchases')

export default function FinanceExcludedSubjectPurchasesPageRoute(): ReactElement {
  return <ExcludedSubjectPage />
}
