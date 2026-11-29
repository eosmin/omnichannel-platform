'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useRef, useState } from 'react'

import { voidReasonOf } from '../../lib/finance/excluded-subject-void'
import { useExcludedSubjectPurchasePages } from '../../lib/finance/use-excluded-subject-purchases'
import { useMoney } from '../../lib/finance/use-money'
import { useDayText } from '../../lib/orders/use-day-text'
import { LoadFailed } from '../settings/states'
import { Button } from '../ui/button'

import { ExcludedSubjectVoidDialog } from './excluded-subject-void-dialog'

// The purchases already recorded, newest first. The seller is shown as the api returns it: a mask. A record is never edited or deleted: it is
// voided for good (a reason of a closed list), and a voided one stays in the list, marked, with nothing to act on.
export function ExcludedSubjectList({ storeId }: { storeId: string }): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject.list')
  const money = useMoney()
  const dayText = useDayText()
  const format = useFormatter()
  const tVoid = useTranslations('finance.purchases.excludedSubject.void')
  const list = useExcludedSubjectPurchasePages(storeId, true)
  // The record being voided: its id and its day, nothing else of it
  const [voiding, setVoiding] = useState<{ id: string; day: string } | null>(null)
  // A voided row has no button left: the focus goes to the title of the list, which is always there
  const title = useRef<HTMLHeadingElement>(null)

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
  // The reason of the closed list, in words; a code this screen does not know is shown as it came, never hidden
  const voidReasonText = (reason: string): string => {
    const known = voidReasonOf(reason)
    return known === undefined ? reason : tVoid(`reasons.${known}`)
  }
  const rows = list.data.pages.flatMap(page => page.data)
  return (
    <section className="flex flex-col gap-3" aria-labelledby="xs-list-title">
      <h2 id="xs-list-title" ref={title} tabIndex={-1} className="text-lg font-semibold">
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
                {row.void === null ? null : (
                  <span className="text-xs font-medium" data-testid="xs-purchase-voided">
                    {t('voided', {
                      reason: voidReasonText(row.void.reason),
                      date: format.dateTime(new Date(row.void.voidedAt), { dateStyle: 'medium' })
                    })}
                  </span>
                )}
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
              {row.void === null ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start sm:self-center"
                  aria-label={t('voidActionLabel', {
                    day: dayText(row.purchasedOn),
                    seller: row.seller.nameMasked ?? t('noMask'),
                    id: row.id.slice(0, 8)
                  })}
                  onClick={() => setVoiding({ id: row.id, day: dayText(row.purchasedOn) })}
                >
                  {t('voidAction')}
                </Button>
              ) : null}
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
      {voiding === null ? null : (
        <ExcludedSubjectVoidDialog
          key={voiding.id}
          purchaseId={voiding.id}
          day={voiding.day}
          open
          onVoidedFocus={() => title.current?.focus()}
          onOpenChange={open => {
            if (!open) setVoiding(null)
          }}
        />
      )}
    </section>
  )
}
