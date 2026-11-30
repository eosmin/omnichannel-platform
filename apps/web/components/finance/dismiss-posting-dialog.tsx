'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useState } from 'react'

import { FinanceLimits } from '@platform/core/domain'

import {
  dismissInputOf,
  dismissReasonProblem,
  type ReopenReasonProblem
} from '../../lib/finance/report-form'
import { useDismissFinancePosting } from '../../lib/finance/use-finance'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { useStore } from '../providers/store-context'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

import { TextField } from './fields'

// Leaving the failed posting of a refunded payment as it is: its sale is never posted and the accountant books what is right by
// hand. The reason typed here stays with the failure (never in the audit log); the api closes it once and answers 404 afterwards.
export function DismissPostingDialog({
  failureId,
  event,
  open,
  onOpenChange,
  onDismissed
}: {
  failureId: string
  event: string
  open: boolean
  onOpenChange: (open: boolean) => void
  // Called after the failure is closed, so the page can move the focus off the row that is gone
  onDismissed: () => void
}): ReactElement {
  const t = useTranslations('finance.postings.dismiss')
  const { storeId } = useStore()
  // Here and not in the form: the form goes away with the dialog, and the answer of a dismissal that runs must still be heard
  const dismiss = useDismissFinancePosting(storeId)
  return (
    <Dialog
      open={open}
      onOpenChange={next => (next || !dismiss.isPending ? onOpenChange(next) : undefined)}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title', { event })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        {open ? (
          <DismissForm
            failureId={failureId}
            dismiss={dismiss}
            onDone={() => onOpenChange(false)}
            onDismissed={onDismissed}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function DismissForm({
  failureId,
  dismiss,
  onDone,
  onDismissed
}: {
  failureId: string
  dismiss: ReturnType<typeof useDismissFinancePosting>
  onDone: () => void
  onDismissed: () => void
}): ReactElement {
  const t = useTranslations('finance.postings.dismiss')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const [reason, setReason] = useState('')
  const [wrong, setWrong] = useState<ReopenReasonProblem | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const { reset } = dismiss
  // The form goes away with the dialog (or the row): the reason goes with it
  useEffect(() => reset, [reset])

  const submit = (formEvent: FormEvent): void => {
    formEvent.preventDefault()
    const problem = dismissReasonProblem(reason)
    if (problem !== null) {
      setWrong(problem)
      return
    }
    if (!guard.enter()) return
    setRefusal(null)
    dismiss.mutate(
      { id: failureId, ...dismissInputOf(reason) },
      {
        onSuccess: () => {
          toast.success(t('done'))
          onDone()
          onDismissed()
        },
        onError: error => setRefusal(errorText(error)),
        onSettled: () => {
          guard.leave()
          // The variables of the mutation hold the reason: nothing of it stays in the hook once the answer is in
          dismiss.reset()
        }
      }
    )
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3" aria-label={t('formLabel')}>
      <ul
        className="flex list-disc flex-col gap-1 pl-5 text-sm"
        data-testid="finance-dismiss-effects"
      >
        <li>{t('effects.unposted')}</li>
        <li>{t('effects.closing')}</li>
        <li>{t('effects.trail')}</li>
      </ul>
      <TextField
        label={t('reason')}
        value={reason}
        maxLength={FinanceLimits.DISMISS_REASON_MAX_LENGTH}
        disabled={dismiss.isPending}
        hint={t('reasonHint')}
        problem={
          wrong === null
            ? null
            : t(`problems.${wrong}`, { max: FinanceLimits.DISMISS_REASON_MAX_LENGTH })
        }
        onChange={next => {
          setReason(next)
          setWrong(null)
          setRefusal(null)
        }}
      />
      {refusal === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {refusal}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onDone} disabled={dismiss.isPending}>
          {t('cancel')}
        </Button>
        <Button
          type="submit"
          variant="destructive"
          disabled={dismiss.isPending}
          busy={dismiss.isPending}
        >
          {t('submit')}
        </Button>
      </div>
    </form>
  )
}
