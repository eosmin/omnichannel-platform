'use client'

import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

// What a saved purchase says about itself without having been refused (the codes of `ExcludedSubjectWarnings`), in words, apart from the
// confirmation and on the screen until the form is edited again (a toast would be gone before it is read). A code this page has no words for says
// nothing: it is never shown as it came.
export function ExcludedSubjectWarnings({
  codes
}: {
  codes: readonly string[]
}): ReactElement | null {
  const t = useTranslations('finance.purchases.excludedSubject.warnings')
  const known = codes.filter(code => t.has(code as 'no_issuer_to_check'))
  if (known.length === 0) return null
  return (
    <div role="status" className="text-sm" data-testid="xs-warnings">
      {known.map(code => (
        <p key={code}>{t(code as 'no_issuer_to_check')}</p>
      ))}
    </div>
  )
}
