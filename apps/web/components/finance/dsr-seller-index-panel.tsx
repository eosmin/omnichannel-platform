'use client'

import { TriangleAlert } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useRef, useState } from 'react'

import type { DsrSellerIndexMarkView } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'

import { useDsrSellerIndexStatus } from '../../lib/finance/use-dsr-seller'
import { useStore } from '../providers/store-context'
import { LoadFailed } from '../settings/states'
import { Button } from '../ui/button'

import { DsrSellerSettleDialog, settleReasonOf } from './dsr-seller-settle-dialog'

// The sellers the nightly index cannot read. While the index has rows still to cover (or an unreadable seller nobody decided) the api refuses
// every request for a seller's data, so the screen says it up front and lists them by the short id of the purchase (never by what they hold).
// The api asks for the permission of the fiscal documents AND the one of the reviewers, so a person without both sees nothing of this.
export function DsrSellerIndexPanel({ storeId }: { storeId: string }): ReactElement | null {
  const { can } = useStore()
  const allowed =
    can(ClientPermissions.FISCAL_MANAGE) && can(ClientPermissions.CUSTOMERS_DSR_REVIEW)
  return allowed ? <Panel storeId={storeId} /> : null
}

function Panel({ storeId }: { storeId: string }): ReactElement | null {
  const t = useTranslations('finance.dsrSeller.index')
  const format = useFormatter()
  const status = useDsrSellerIndexStatus(storeId, true)
  const [settling, setSettling] = useState<DsrSellerIndexMarkView | null>(null)
  const title = useRef<HTMLHeadingElement>(null)

  if (status.isError && status.data === undefined) {
    return <LoadFailed error={status.error} onRetry={() => void status.refetch()} />
  }
  if (status.data === undefined) {
    return (
      <p role="status" className="text-muted-foreground text-sm">
        {t('loading')}
      </p>
    )
  }
  const { pending, data, hasMore } = status.data
  if (pending === 0 && data.length === 0) return null
  const day = (iso: string): string => format.dateTime(new Date(iso), { dateStyle: 'medium' })
  const reasonText = (code: string): string => {
    const known = settleReasonOf(code)
    return known === undefined ? code : t(`settle.reasons.${known}`)
  }

  return (
    <section aria-labelledby="dsr-seller-index-title" className="flex flex-col gap-3">
      <h2 id="dsr-seller-index-title" ref={title} tabIndex={-1} className="text-lg font-semibold">
        {t('title')}
      </h2>
      {pending > 0 ? (
        <div role="status" className="flex items-start gap-2 rounded-md border p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>{t('pending', { count: pending })}</p>
        </div>
      ) : null}
      {status.isError ? (
        <div role="alert" className="flex items-center gap-3 text-sm">
          <span>{t('refreshFailed')}</span>
          <Button variant="outline" size="sm" onClick={() => void status.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {data.length === 0 ? null : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">{t('caption')}</caption>
            <thead>
              <tr className="text-left">
                <th scope="col" className="py-2 pr-3">
                  {t('columns.purchase')}
                </th>
                <th scope="col" className="py-2 pr-3">
                  {t('columns.flagged')}
                </th>
                <th scope="col" className="py-2 pr-3">
                  {t('columns.decision')}
                </th>
                <th scope="col" className="py-2">
                  {t('columns.actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map(mark => {
                const label = mark.purchaseId.slice(0, 8)
                const waiting = mark.settledAt === null || mark.needsDecision
                return (
                  <tr key={mark.id} className="border-t align-top">
                    <td className="py-2 pr-3">{label}</td>
                    <td className="py-2 pr-3">{day(mark.flaggedAt)}</td>
                    <td className="py-2 pr-3">
                      {mark.settledAt === null ? (
                        t('undecided')
                      ) : (
                        <>
                          <span>
                            {mark.settleReason === null
                              ? t('decidedNoReason', { day: day(mark.settledAt) })
                              : t('decided', {
                                  day: day(mark.settledAt),
                                  reason: reasonText(mark.settleReason)
                                })}
                          </span>
                          {mark.needsDecision ? (
                            <span className="text-muted-foreground block">{t('stale')}</span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="py-2">
                      {waiting ? (
                        <Button size="sm" onClick={() => setSettling(mark)}>
                          {t('actions.settle')}
                          <span className="sr-only"> {label}</span>
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {hasMore ? <p className="text-muted-foreground text-sm">{t('hasMore')}</p> : null}
      {settling === null ? null : (
        <DsrSellerSettleDialog
          storeId={storeId}
          purchaseId={settling.purchaseId}
          label={settling.purchaseId.slice(0, 8)}
          onSettledFocus={() => title.current?.focus()}
          onOpenChange={open => {
            if (!open) setSettling(null)
          }}
        />
      )}
    </section>
  )
}
