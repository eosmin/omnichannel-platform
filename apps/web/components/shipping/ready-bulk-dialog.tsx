'use client'

import { useTranslations } from 'next-intl'
import { type ReactElement, useState } from 'react'

import type { ReadyBulkResultView, ShipmentRowView } from '@platform/api-client'

import { readySummaryOf } from '../../lib/shipping/ready-selection'
import { useMarkShipmentsReady } from '../../lib/shipping/use-shipping-screens'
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

// "Ready for delivery" in bulk: it asks first and says what follows, then says what happened to each one
export function ReadyBulkDialog({
  storeId,
  shipments,
  onClose,
  onFocusAfterRun
}: {
  storeId: string
  // The guides as they were when the dialog opened: the list reloads under it
  shipments: readonly ShipmentRowView[]
  // Null when nothing was answered
  onClose: (results: readonly ReadyBulkResultView[] | null) => void
  onFocusAfterRun: () => void
}): ReactElement {
  const t = useTranslations('shipments.ready')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const mark = useMarkShipmentsReady(storeId)
  const [asked] = useState(shipments)
  const [results, setResults] = useState<readonly ReadyBulkResultView[] | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const summary = results === null ? null : readySummaryOf(results)
  const nameOf = (id: string): string => {
    const found = asked.find(shipment => shipment.id === id)
    return found?.guideNumber ?? found?.orderNumber ?? ''
  }
  const run = (): void => {
    if (!guard.enter()) return
    setRefusal(null)
    mark.mutate(
      asked.map(shipment => shipment.id),
      {
        onSuccess: answer => setResults(answer.results),
        onError: error => setRefusal(errorText(error)),
        onSettled: guard.leave
      }
    )
  }
  return (
    <AlertDialog
      open
      onOpenChange={open => (open || mark.isPending ? undefined : onClose(results))}
    >
      <AlertDialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        // After a run the button that opened this may be gone with the rows: the page takes the focus itself
        onCloseAutoFocus={event => {
          if (results === null) return
          event.preventDefault()
          onFocusAfterRun()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t('title', { count: asked.length })}</AlertDialogTitle>
          <AlertDialogDescription>
            {summary === null ? t('description') : t('after')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {summary === null ? null : (
          <div className="flex flex-col gap-2 text-sm" role="status">
            <p>{t('updated', { count: summary.updated })}</p>
            {summary.already === 0 ? null : <p>{t('already', { count: summary.already })}</p>}
            {summary.pending.length === 0 ? null : (
              <>
                <p>{t('pending', { count: summary.pending.length })}</p>
                <ul className="list-disc pl-5">
                  {summary.pending.map(result => (
                    <li key={result.shipmentId}>
                      {t('pendingLine', {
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
          <AlertDialogCancel disabled={mark.isPending}>
            {summary === null ? t('back') : t('close')}
          </AlertDialogCancel>
          {summary === null ? (
            <Button busy={mark.isPending} onClick={run}>
              {t('confirm')}
            </Button>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
