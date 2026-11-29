'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react'

import { SELLER_INDEX_SETTLE_REASONS, type SellerIndexSettleReason } from '@platform/core/domain'

import { useSettleDsrSellerIndexMark } from '../../lib/finance/use-dsr-seller'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

import { SelectField } from './fields'

const REASON_FIELD = 'dsr-seller-settle-reason'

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
  onOpenChange
}: {
  storeId: string
  purchaseId: string
  // The short id of the purchase as the list shows it: the dialog says nothing else about it
  label: string
  onOpenChange: (open: boolean) => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.index.settle')
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { id: label })}</DialogDescription>
        </DialogHeader>
        <SettleForm storeId={storeId} purchaseId={purchaseId} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function SettleForm({
  storeId,
  purchaseId,
  onDone
}: {
  storeId: string
  purchaseId: string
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
  const { reset } = settling
  useEffect(() => reset, [reset])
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
          onDone()
        },
        onError: error => setRefusal(errorText(error)),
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
        <Button type="button" variant="outline" disabled={settling.isPending} onClick={onDone}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={settling.isPending}>
          {settling.isPending ? t('submitting') : t('submit')}
        </Button>
      </div>
    </form>
  )
}
