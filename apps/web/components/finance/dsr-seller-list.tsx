'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useState } from 'react'

import type { DsrSellerRequestView } from '@platform/api-client'
import { type DsrSellerDecisionReason, DsrStatus } from '@platform/core/domain'

import { dsrSellerReasonOf } from '../../lib/finance/dsr-seller-reason'
import {
  DsrSellerDecisions,
  type DsrSellerDecisionKind,
  useDsrSellerRequestPages
} from '../../lib/finance/use-dsr-seller'
import { LoadFailed } from '../settings/states'
import { Button } from '../ui/button'

import { DsrSellerDecisionDialog } from './dsr-seller-decision-dialog'
import { DsrSellerDownloadDialog } from './dsr-seller-download-dialog'

const KNOWN_STATUSES: readonly string[] = Object.values(DsrStatus)

// The requests of the sellers, newest first. A request is named by the day it was made and its short id, never by the seller (the api has no
// name or number to give). What can be done depends on the state: a request waiting for review is approved or rejected, an approved one is
// closed (the retained records are then summarized) or rejected, and an ended one only shows how it ended.
export function DsrSellerList({ storeId }: { storeId: string }): ReactElement {
  const t = useTranslations('finance.dsrSeller.list')
  const tReasons = useTranslations('finance.dsrSeller.decision.reasons')
  const format = useFormatter()
  const list = useDsrSellerRequestPages(storeId, true)
  const [deciding, setDeciding] = useState<{
    id: string
    kind: DsrSellerDecisionKind
    day: string
  } | null>(null)
  // Only the id and the day: the file and its password live in the dialog and nowhere else
  const [downloading, setDownloading] = useState<{ id: string; day: string } | null>(null)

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
  const day = (iso: string): string => format.dateTime(new Date(iso), { dateStyle: 'medium' })
  // A date without a time ('2037-03-01') is a calendar day: read and drawn in UTC, so no time zone moves it
  const dayOnly = (text: string): string =>
    format.dateTime(new Date(`${text}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' })
  const statusText = (status: string): string =>
    KNOWN_STATUSES.includes(status) ? t(`status.${status}` as 'status.completed') : status

  return (
    <section aria-labelledby="dsr-seller-list-title" className="flex flex-col gap-3">
      <h2 id="dsr-seller-list-title" className="text-lg font-semibold">
        {t('title')}
      </h2>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">{t('caption')}</caption>
            <thead>
              <tr className="text-left">
                <th scope="col" className="py-2 pr-3">
                  {t('columns.requested')}
                </th>
                <th scope="col" className="py-2 pr-3">
                  {t('columns.status')}
                </th>
                <th scope="col" className="py-2 pr-3">
                  {t('columns.deadline')}
                </th>
                <th scope="col" className="py-2 pr-3">
                  {t('columns.purchases')}
                </th>
                <th scope="col" className="py-2">
                  {t('columns.actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <Row
                  key={row.id}
                  row={row}
                  requestedDay={day(row.requestedAt)}
                  deadlineDay={day(row.deadlineAt)}
                  statusText={statusText(row.status)}
                  reasonText={reasonTextOf(row.notes, tReasons)}
                  retainedDay={
                    row.retainedRecordsSummary === null
                      ? null
                      : dayOnly(row.retainedRecordsSummary.retentionEndsOn)
                  }
                  onDecide={kind => setDeciding({ id: row.id, kind, day: day(row.requestedAt) })}
                  onDownload={() => setDownloading({ id: row.id, day: day(row.requestedAt) })}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.isError ? (
        <div role="alert" className="flex items-center gap-3 text-sm">
          <span>{t('moreFailed')}</span>
          <Button variant="outline" size="sm" onClick={() => void list.fetchNextPage()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}
      {list.hasNextPage ? (
        <div>
          <Button
            variant="outline"
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {t('more')}
          </Button>
        </div>
      ) : null}
      {deciding === null ? null : (
        <DsrSellerDecisionDialog
          storeId={storeId}
          requestId={deciding.id}
          kind={deciding.kind}
          day={deciding.day}
          onOpenChange={open => {
            if (!open) setDeciding(null)
          }}
        />
      )}
      {downloading === null ? null : (
        <DsrSellerDownloadDialog
          storeId={storeId}
          requestId={downloading.id}
          day={downloading.day}
          onOpenChange={open => {
            if (!open) setDownloading(null)
          }}
        />
      )}
    </section>
  )
}

// The reason the reviewer chose (the api keeps it in the notes of the request; its `rejectionReason` only says a reviewer decided), in words; a code this screen does not know is shown as it came, never hidden
function reasonTextOf(
  code: string | null,
  t: (key: DsrSellerDecisionReason) => string
): string | null {
  if (code === null) return null
  const known = dsrSellerReasonOf(code)
  return known === undefined ? code : t(known)
}

function Row({
  row,
  requestedDay,
  deadlineDay,
  statusText,
  reasonText,
  retainedDay,
  onDecide,
  onDownload
}: {
  row: DsrSellerRequestView
  requestedDay: string
  deadlineDay: string
  statusText: string
  reasonText: string | null
  retainedDay: string | null
  onDecide: (kind: DsrSellerDecisionKind) => void
  onDownload: () => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.list')
  // The short id tells two requests of one day apart in the name of a button (never anything of the seller)
  const label = `${requestedDay} (${row.id.slice(0, 8)})`
  const review = row.status === String(DsrStatus.MANUAL_REVIEW)
  const inProgress = row.status === String(DsrStatus.IN_PROGRESS)
  // The file stands while the request is approved or closed (the api answers 409 once it expired or is not made yet)
  const hasFile = inProgress || row.status === String(DsrStatus.COMPLETED)
  const retained = row.retainedRecordsSummary
  return (
    <tr className="border-t align-top">
      <td className="py-2 pr-3">{requestedDay}</td>
      <td className="py-2 pr-3">
        <span>{statusText}</span>
        {row.indexGaps > 0 ? (
          <span className="text-muted-foreground block">
            {t('indexGaps', { count: row.indexGaps })}
          </span>
        ) : null}
        {reasonText === null ? null : (
          <span className="text-muted-foreground block">
            {t('decisionReason', { reason: reasonText })}
          </span>
        )}
        {retained === null || retainedDay === null ? null : (
          <span className="text-muted-foreground block">
            {t('retained', {
              purchases: retained.purchases,
              documents: retained.documents,
              day: retainedDay
            })}
            {retained.inference ? ` ${t('inference')}` : ''}
          </span>
        )}
      </td>
      <td className="py-2 pr-3">{deadlineDay}</td>
      <td className="py-2 pr-3">{row.purchaseIds.length}</td>
      <td className="py-2">
        <div className="flex flex-wrap gap-2">
          {review ? (
            <Button size="sm" onClick={() => onDecide(DsrSellerDecisions.APPROVE)}>
              {t('actions.approve')}
              <span className="sr-only"> {label}</span>
            </Button>
          ) : null}
          {inProgress ? (
            <Button size="sm" onClick={() => onDecide(DsrSellerDecisions.CLOSE)}>
              {t('actions.close')}
              <span className="sr-only"> {label}</span>
            </Button>
          ) : null}
          {hasFile ? (
            <Button size="sm" variant="outline" onClick={onDownload}>
              {t('actions.download')}
              <span className="sr-only"> {label}</span>
            </Button>
          ) : null}
          {review || inProgress ? (
            <Button size="sm" variant="outline" onClick={() => onDecide(DsrSellerDecisions.REJECT)}>
              {t('actions.reject')}
              <span className="sr-only"> {label}</span>
            </Button>
          ) : null}
        </div>
      </td>
    </tr>
  )
}
