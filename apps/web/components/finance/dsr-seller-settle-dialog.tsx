'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react'

import { SELLER_INDEX_SETTLE_REASONS, type SellerIndexSettleReason } from '@platform/core/domain'
import { ClientErrorCodes } from '@platform/core/errors'

import { errorCodeOf } from '../../lib/error-message'
import { useSettleDsrSellerIndexMark } from '../../lib/finance/use-dsr-seller'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

import { SelectField } from './fields'

const REASON_FIELD = 'dsr-seller-settle-reason'
// The api client has no timeout of its own, so a request that never answers would keep the dialog shut: after this long the person may leave
export const SETTLE_STUCK_MS = 20_000

// The reason a person chose, if it is one of the closed list (a value outside it never reaches the api)
export function settleReasonOf(value: string): SellerIndexSettleReason | undefined {
  return SELLER_INDEX_SETTLE_REASONS.find(known => known === value)
}

// Leaves an unreadable seller out of the index: the request for the data of a seller is refused while one is undecided, so this is a decision of
// the organization that the seller cannot be found by a request. The reason is a code of a CLOSED list; the form lives only while the dialog is open.
export function DsrSellerSettleDialog({
  storeId,
  purchaseId,
  label,
  onSettledFocus,
  onOpenChange
}: {
  storeId: string
  purchaseId: string
  // The short id of the purchase as the list shows it: the dialog says nothing else about it
  label: string
  // Where the focus goes when the dialog closes after a decision: the row that held the button no longer offers it, so the opener is gone
  onSettledFocus: () => void
  onOpenChange: (open: boolean) => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.index.settle')
  // The decision goes on while the request is in flight: Esc, the overlay and the X are ignored until it ends, so its answer is always seen
  const [busy, setBusy] = useState(false)
  const settled = useRef(false)
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!busy) onOpenChange(open)
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        onCloseAutoFocus={event => {
          if (!settled.current) return
          event.preventDefault()
          onSettledFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { id: label })}</DialogDescription>
        </DialogHeader>
        <SettleForm
          storeId={storeId}
          purchaseId={purchaseId}
          onBusyChange={setBusy}
          onSettled={() => {
            settled.current = true
          }}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

function SettleForm({
  storeId,
  purchaseId,
  onBusyChange,
  onSettled,
  onDone
}: {
  storeId: string
  purchaseId: string
  onBusyChange: (busy: boolean) => void
  onSettled: () => void
  onDone: () => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.index.settle')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const settling = useSettleDsrSellerIndexMark(storeId)
  const [reason, setReason] = useState('')
  const [problem, setProblem] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const { reset, isPending } = settling
  // Defence in depth: `gcTime: 0` already collects the mutation when the dialog goes
  useEffect(() => reset, [reset])
  // A request that has not answered after SETTLE_STUCK_MS no longer holds the dialog (the status is read again whenever it does end)
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    if (!isPending) {
      setStuck(false)
      onBusyChange(false)
      return undefined
    }
    onBusyChange(true)
    const timer = setTimeout(() => {
      setStuck(true)
      onBusyChange(false)
    }, SETTLE_STUCK_MS)
    return () => clearTimeout(timer)
  }, [isPending, onBusyChange])
  useEffect(() => {
    form.current?.querySelector<HTMLElement>(`[data-field="${REASON_FIELD}"]`)?.focus()
  }, [])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const chosen = settleReasonOf(reason)
    if (chosen === undefined) {
      setProblem(true)
      form.current?.querySelector<HTMLElement>(`[data-field="${REASON_FIELD}"]`)?.focus()
      return
    }
    if (!guard.enter()) return
    setProblem(false)
    setRefusal(null)
    settling.mutate(
      { purchaseId, body: { reason: chosen } },
      {
        onSuccess: () => {
          toast.success(t('done'))
          onSettled()
          onDone()
        },
        // A conflict is somebody who decided first (the status is read again): it has its own words
        onError: error =>
          setRefusal(
            errorCodeOf(error) === ClientErrorCodes.RESOURCE_CONFLICT
              ? t('outOfDate')
              : errorText(error, { allOf: true })
          ),
        onSettled: guard.leave
      }
    )
  }

  return (
    <form
      ref={form}
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-3"
      aria-label={t('title')}
    >
      <p className="text-muted-foreground text-sm">{t('effect')}</p>
      <SelectField
        label={t('reason.label')}
        value={reason}
        fieldName={REASON_FIELD}
        disabled={settling.isPending}
        problem={problem ? t('reason.required') : null}
        onChange={value => {
          setReason(value)
          setProblem(false)
          setRefusal(null)
        }}
      >
        <option value="">{t('reason.none')}</option>
        {SELLER_INDEX_SETTLE_REASONS.map(known => (
          <option key={known} value={known}>
            {t(`reasons.${known}`)}
          </option>
        ))}
      </SelectField>
      {refusal === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {refusal}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={settling.isPending && !stuck}
          onClick={onDone}
        >
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={settling.isPending}>
          {settling.isPending ? t('submitting') : t('submit')}
        </Button>
      </div>
    </form>
  )
}
