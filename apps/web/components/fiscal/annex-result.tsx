'use client'

import { CircleCheck, TriangleAlert } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

import { AppPaths } from '@platform/api-client'

import {
  type AnnexFailure,
  AnnexFailureKinds,
  type AnnexRefusalTarget,
  AnnexRefusalTargets
} from '../../lib/fiscal/annex-error'
import type { AnnexNotice } from '../../lib/fiscal/annex-notices'
import { useErrorText } from '../../lib/use-error-text'

// What the file of a month said when it was saved: counted, never named (the api sends counts only), and what a refusal asks the staff to do.
export function AnnexSaved({
  fileName,
  notices
}: {
  fileName: string
  notices: readonly AnnexNotice[]
}): ReactElement {
  const t = useTranslations('finance.fiscal.annexes')
  return (
    <div
      role="status"
      className="flex flex-col gap-2 rounded-md border p-3 text-sm"
      data-testid="annex-saved"
    >
      <p className="flex items-center gap-2 font-medium">
        <CircleCheck aria-hidden className="size-4" />
        {t('saved', { name: fileName })}
      </p>
      {notices.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground text-xs">{t('noticesTitle')}</p>
          <ul className="list-disc pl-5" data-testid="annex-notices">
            {notices.map(notice => (
              <li key={notice.code}>{t(`notices.${notice.code}`, { count: notice.count })}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-muted-foreground text-xs">{t('personalData')}</p>
    </div>
  )
}

// Where each kind of refusal is fixed, and the words that say so; a refusal with no known target says nothing about it
const FIXES: Readonly<
  Record<
    AnnexRefusalTarget,
    {
      todo: 'refused.whatToDo' | 'refused.whatToDoExcludedSubject'
      link: 'refused.purchasesLink' | 'refused.excludedSubjectLink'
      href: string
    }
  >
> = {
  [AnnexRefusalTargets.RECEIPTS]: {
    todo: 'refused.whatToDo',
    link: 'refused.purchasesLink',
    href: AppPaths.finance.purchases
  },
  [AnnexRefusalTargets.EXCLUDED_SUBJECT]: {
    todo: 'refused.whatToDoExcludedSubject',
    link: 'refused.excludedSubjectLink',
    href: AppPaths.finance.excludedSubjectPurchases
  }
}

export function AnnexFailed({ failure }: { failure: AnnexFailure }): ReactElement {
  const t = useTranslations('finance.fiscal.annexes')
  const generic = useErrorText()
  const box = 'flex flex-col gap-2 rounded-md border border-destructive/40 p-3 text-sm'
  if (failure.kind === AnnexFailureKinds.REFUSED) {
    const fix = failure.target === null ? null : FIXES[failure.target]
    const body =
      failure.code === null
        ? t('refused.generic')
        : t(`refused.${failure.code}` as 'refused.title', { count: failure.count ?? 0 })
    return (
      <div role="alert" className={box} data-testid="annex-refused">
        <p className="flex items-center gap-2 font-medium">
          <TriangleAlert aria-hidden className="size-4" />
          {t('refused.title')}
        </p>
        <p>{body}</p>
        {failure.ids.length === 0 ? null : (
          <div>
            <p className="text-muted-foreground text-xs">
              {t('refused.firstIds', { shown: failure.ids.length })}
            </p>
            <ul className="font-mono text-xs" data-testid="annex-refused-ids">
              {failure.ids.map(id => (
                <li key={id}>{id}</li>
              ))}
            </ul>
          </div>
        )}
        {failure.code === null ? null : <p>{t('refused.oneAtATime')}</p>}
        {fix === null ? null : (
          <>
            <p>{t(fix.todo)}</p>
            <Link
              href={fix.href}
              className="text-primary w-fit underline underline-offset-2 pointer-coarse:min-h-11"
            >
              {t(fix.link)}
            </Link>
          </>
        )}
      </div>
    )
  }
  const text =
    failure.kind === AnnexFailureKinds.OTHER
      ? generic(failure.error)
      : t(`failures.${failure.kind}`)
  return (
    <div role="alert" className={box} data-testid="annex-failed">
      <p className="flex items-center gap-2">
        <TriangleAlert aria-hidden className="size-4" />
        {text}
      </p>
    </div>
  )
}
