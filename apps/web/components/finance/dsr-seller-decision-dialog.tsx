'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useId, useRef, useState } from 'react'

import { DsrSellerDecisionReasons } from '@platform/core/domain'

import { dsrSellerChoiceOf, dsrSellerReasonsFor } from '../../lib/finance/dsr-seller-reason'
import {
  DsrSellerDecisions,
  type DsrSellerDecisionKind,
  useDsrSellerDecision
} from '../../lib/finance/use-dsr-seller'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

import { SelectField } from './fields'

const REASON_FIELD = 'dsr-seller-reason'

// Approves, rejects or closes the request of a seller. The reason is a code of a CLOSED list (never free text about a third party); approving
// also asks for a ticked box, as a written decision. The form lives only while the dialog is open.
export function DsrSellerDecisionDialog({
  storeId,
  requestId,
  kind,
  day,
  onOpenChange
}: {
  storeId: string
  requestId: string
  kind: DsrSellerDecisionKind
  // The day the request was made as the list shows it: the dialog says nothing else about it
  day: string
  onOpenChange: (open: boolean) => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.decision')
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(`${kind}.title`)}</DialogTitle>
          <DialogDescription>{t(`${kind}.description`, { day })}</DialogDescription>
        </DialogHeader>
        <DecisionForm
          storeId={storeId}
          requestId={requestId}
          kind={kind}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

function DecisionForm({
  storeId,
  requestId,
  kind,
  onDone
}: {
  storeId: string
  requestId: string
  kind: DsrSellerDecisionKind
  onDone: () => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.decision')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const deciding = useDsrSellerDecision(storeId)
  const confirmId = useId()
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [problem, setProblem] = useState<'reason' | 'confirm' | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const checkbox = useRef<HTMLInputElement>(null)
  const { reset } = deciding
  useEffect(() => reset, [reset])
  useEffect(() => {
    form.current?.querySelector<HTMLElement>(`[data-field="${REASON_FIELD}"]`)?.focus()
  }, [])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const chosen = dsrSellerChoiceOf(reason, kind)
    if (chosen === undefined) {
      setProblem('reason')
      form.current?.querySelector<HTMLElement>(`[data-field="${REASON_FIELD}"]`)?.focus()
      return
    }
    if (kind === DsrSellerDecisions.APPROVE && !confirmed) {
      setProblem('confirm')
      checkbox.current?.focus()
      return
    }
    if (!guard.enter()) return
    setProblem(null)
    setRefusal(null)
    deciding.mutate(
      kind === DsrSellerDecisions.APPROVE
        ? // The only reason an approval takes (`dsrSellerChoiceOf` already refused any other)
          {
            kind,
            id: requestId,
            body: { confirm: true, reason: DsrSellerDecisionReasons.IDENTITY_VERIFIED }
          }
        : kind === DsrSellerDecisions.REJECT
          ? { kind, id: requestId, body: { reason: chosen } }
          : { kind, id: requestId, body: { reason: chosen } },
      {
        onSuccess: () => {
          toast.success(t(`${kind}.done`))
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
      aria-label={t(`${kind}.title`)}
    >
      <p className="text-muted-foreground text-sm">{t(`${kind}.effect`)}</p>
      <SelectField
        label={t('reason.label')}
        value={reason}
        fieldName={REASON_FIELD}
        disabled={deciding.isPending}
        problem={problem === 'reason' ? t('reason.required') : null}
        onChange={value => {
          setReason(value)
          setProblem(null)
          setRefusal(null)
        }}
      >
        <option value="">{t('reason.none')}</option>
        {dsrSellerReasonsFor(kind).map(known => (
          <option key={known} value={known}>
            {t(`reasons.${known}`)}
          </option>
        ))}
      </SelectField>
      {kind === DsrSellerDecisions.APPROVE ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={confirmId} className="flex items-start gap-2 text-sm">
            <input
              id={confirmId}
              ref={checkbox}
              type="checkbox"
              className="mt-1"
              checked={confirmed}
              disabled={deciding.isPending}
              aria-invalid={problem === 'confirm'}
              aria-describedby={problem === 'confirm' ? `${confirmId}-error` : undefined}
              onChange={event => {
                setConfirmed(event.target.checked)
                setProblem(null)
              }}
            />
            <span>{t('approve.confirm')}</span>
          </label>
          {problem === 'confirm' ? (
            <p id={`${confirmId}-error`} role="alert" className="text-destructive text-sm">
              {t('approve.confirmRequired')}
            </p>
          ) : null}
        </div>
      ) : null}
      {refusal === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {refusal}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={deciding.isPending} onClick={onDone}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={deciding.isPending}>
          {deciding.isPending ? t('submitting') : t(`${kind}.submit`)}
        </Button>
      </div>
    </form>
  )
}
