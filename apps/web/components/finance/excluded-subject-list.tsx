'use client'

import { useTranslations } from 'next-intl'
import type { ReactElement } from 'react'

import { useExcludedSubjectPurchasePages } from '../../lib/finance/use-excluded-subject-purchases'
import { useMoney } from '../../lib/finance/use-money'
import { useDayText } from '../../lib/orders/use-day-text'
import { LoadFailed } from '../settings/states'
import { Button } from '../ui/button'

// The purchases already recorded, newest first. The seller is shown as the api returns it: a mask. A record is never edited or deleted, so
// there is nothing to act on here.
export function ExcludedSubjectList({ storeId }: { storeId: string }): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject.list')
  const money = useMoney()
  const dayText = useDayText()
  const list = useExcludedSubjectPurchasePages(storeId, true)

  if (list.isError && list.data === undefined) {
    return <LoadFailed error={list.error} onRetry={() => void list.refetch()} />
  }
  if (list.data === undefined) {
    return (
      <p role="status" className="text-muted-foreground text-sm">
        {t('loading')}
      </p>
    )
  }
  const rows = list.data.pages.flatMap(page => page.data)
  return (
    <section className="flex flex-col gap-3" aria-labelledby="xs-list-title">
      <h2 id="xs-list-title" className="text-lg font-semibold">
        {t('title')}
      </h2>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty')}</p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="xs-purchases">
          {rows.map(row => (
            <li
              key={row.id}
              data-testid="xs-purchase-row"
              className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">{row.seller.nameMasked ?? t('noMask')}</span>
                <span className="text-muted-foreground text-sm">
                  {t('document', {
                    code: row.seller.documentType,
                    number: row.seller.documentMasked ?? t('noMask')
                  })}
                </span>
                <span className="text-muted-foreground text-xs">
                  {t('summary', { date: dayText(row.purchasedOn), lines: row.lines.length })}
                </span>
              </div>
              <dl className="grid grid-cols-3 gap-4 text-sm sm:text-right">
                <div>
                  <dt className="text-muted-foreground text-xs">{t('total')}</dt>
                  <dd className="font-medium">{money(row.amountCents)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-xs">{t('incomeTax')}</dt>
                  <dd>{money(row.incomeTaxWithheldCents)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-xs">{t('vat')}</dt>
                  <dd>{money(row.vatWithheldCents)}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}
      {list.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {t('refreshFailed')}
        </p>
      ) : null}
      {list.hasNextPage ? (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {t('loadMore')}
        </Button>
      ) : null}
    </section>
  )
}
