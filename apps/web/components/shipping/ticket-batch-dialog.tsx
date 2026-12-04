'use client'

import { useTranslations } from 'next-intl'
import { type ReactElement, useState } from 'react'

import type { ShipmentRowView, TicketBatchView, TicketResultView } from '@platform/api-client'

import { ticketSummaryOf } from '../../lib/shipping/ready-selection'
import { saveTicketFile } from '../../lib/shipping/save-ticket-file'
import { useTicketBatch } from '../../lib/shipping/use-shipping-screens'
import { useSubmitGuard } from '../../lib/submit-guard'
import { useErrorText } from '../../lib/use-error-text'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../ui/alert-dialog'
import { Button } from '../ui/button'

// The tickets of the chosen parcels in one PDF to print: it says first that printing delivers nothing, then which parcels have none
export function TicketBatchDialog({
  storeId,
  shipments,
  onClose
}: {
  storeId: string
  // The guides as they were when the dialog opened
  shipments: readonly ShipmentRowView[]
  // Null when nothing was answered
  onClose: (results: readonly TicketResultView[] | null) => void
}): ReactElement {
  const t = useTranslations('shipments.tickets')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const batch = useTicketBatch(storeId)
  const [asked] = useState(shipments)
  // The file lives as long as the dialog
  const [view, setView] = useState<TicketBatchView | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const summary = view === null ? null : ticketSummaryOf(view.results)
  const file = view?.pdf ?? null
  const nameOf = (id: string): string => {
    const found = asked.find(shipment => shipment.id === id)
    return found?.guideNumber ?? found?.orderNumber ?? ''
  }
  const run = (): void => {
    if (!guard.enter()) return
    setRefusal(null)
    batch.mutate(
      asked.map(shipment => shipment.id),
      {
        onSuccess: answer => setView(answer),
        onError: error => setRefusal(errorText(error)),
        onSettled: guard.leave
      }
    )
  }
  return (
    <AlertDialog
      open
      onOpenChange={open => (open || batch.isPending ? undefined : onClose(view?.results ?? null))}
    >
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('title', { count: asked.length })}</AlertDialogTitle>
          <AlertDialogDescription>{t('description')}</AlertDialogDescription>
        </AlertDialogHeader>
        {summary === null ? null : (
          <div className="flex flex-col gap-2 text-sm" role="status">
            <p>{t('included', { count: summary.included })}</p>
            {summary.leftOut.length === 0 ? null : (
              <>
                <p>{t('leftOut', { count: summary.leftOut.length })}</p>
                <ul className="list-disc pl-5">
                  {summary.leftOut.map(result => (
                    <li key={result.shipmentId}>
                      {t('leftOutLine', {
                        guide: nameOf(result.shipmentId),
                        reason: t(`outcome.${result.outcome}`)
                      })}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        {refusal === null ? null : (
          <p role="alert" className="text-destructive text-sm">
            {refusal}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={batch.isPending}>
            {view === null ? t('back') : t('close')}
          </AlertDialogCancel>
          {view === null ? (
            <Button busy={batch.isPending} onClick={run}>
              {t('confirm')}
            </Button>
          ) : null}
          {file === null ? null : (
            <Button onClick={() => saveTicketFile(t('fileName'), file)}>{t('download')}</Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
