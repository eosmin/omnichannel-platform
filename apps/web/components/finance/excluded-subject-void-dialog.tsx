'use client'

import { TriangleAlert } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react'

import { ApiError } from '@platform/api-client'
import {
  EXCLUDED_SUBJECT_VOID_REASONS,
  PURCHASE_RECTIFICATION_REASONS
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'

import { excludedSubjectRefusalOf } from '../../lib/finance/excluded-subject-error'
import { recordExportedMonthsOf, voidReasonOf } from '../../lib/finance/excluded-subject-void'
import { rectificationReasonOf } from '../../lib/finance/purchase-rectification'
import { useVoidExcludedSubjectPurchase } from '../../lib/finance/use-excluded-subject-purchases'
import { useMonthsText } from '../../lib/finance/use-months-text'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { useStore } from '../providers/store-context'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

import { SelectField } from './fields'

const REASON_FIELD = 'void-reason'
const RECTIFICATION_FIELD = 'void-rectification-reason'

// Voiding the record of a purchase from an excluded subject (D20b-3): final, with a reason of a closed list. When an exported annex already held
// the record, the same dialog turns into a rectification (a second reason, for who manages the fiscal documents of every store). Nothing the
// person chose leaves this form: the reasons live in its state only, and the form is gone when the dialog closes.
export function ExcludedSubjectVoidDialog({
  purchaseId,
  day,
  open,
  onVoidedFocus,
  onOpenChange
}: {
  purchaseId: string
  // The day of the purchase as the list shows it: the dialog says nothing else about the record (never the seller)
  day: string
  open: boolean
  // Where the focus goes when the dialog closes after the record was voided: the button of its row is gone, so the opener no longer exists
  onVoidedFocus: () => void
  onOpenChange: (open: boolean) => void
}): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject.void')
  const voided = useRef(false)
  // The void goes on while the request is in flight: Escape, the overlay and the X are ignored until it ends, so its answer is always seen
  const [busy, setBusy] = useState(false)
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        onCloseAutoFocus={event => {
          if (!voided.current) return
          event.preventDefault()
          onVoidedFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { day })}</DialogDescription>
        </DialogHeader>
        {open ? (
          <VoidForm
            purchaseId={purchaseId}
            onBusy={setBusy}
            onVoided={() => {
              voided.current = true
            }}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function VoidForm({
  purchaseId,
  onBusy,
  onVoided,
  onDone
}: {
  purchaseId: string
  onBusy: (busy: boolean) => void
  onVoided: () => void
  onDone: () => void
}): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject')
  const errorText = useErrorText()
  const monthsText = useMonthsText()
  const { storeId } = useStore()
  const guard = useSubmitGuard()
  const voiding = useVoidExcludedSubjectPurchase(storeId)
  const [reason, setReason] = useState('')
  const [reasonProblem, setReasonProblem] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  // An exported annex held the record: the void is a rectification, with its own reason
  const [exported, setExported] = useState<readonly string[] | null>(null)
  // The focus moves once, when the rectification appears: a second refusal with other months does not take it back
  const held = exported !== null
  const [rectification, setRectification] = useState('')
  const [rectificationProblem, setRectificationProblem] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const { reset, isPending } = voiding
  useEffect(() => {
    onBusy(isPending)
    return () => onBusy(false)
  }, [isPending, onBusy])
  // What was chosen is forgotten with the form: the mutation is reset when the dialog goes
  useEffect(() => reset, [reset])
  const focus = (field: string): void =>
    form.current?.querySelector<HTMLElement>(`[data-field="${field}"]`)?.focus()
  useEffect(() => focus(REASON_FIELD), [])
  useEffect(() => {
    if (held) focus(RECTIFICATION_FIELD)
  }, [held])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const chosen = voidReasonOf(reason)
    if (chosen === undefined) {
      setReasonProblem(true)
      focus(REASON_FIELD)
      return
    }
    const rectified = rectificationReasonOf(rectification)
    if (exported !== null && rectified === undefined) {
      setRectificationProblem(true)
      focus(RECTIFICATION_FIELD)
      return
    }
    if (!guard.enter()) return
    voiding.mutate(
      {
        id: purchaseId,
        // Only reasons of the closed lists: no free text goes to the api
        input: {
          reason: chosen,
          ...(exported !== null && rectified !== undefined
            ? { rectification: { reason: rectified } }
            : {})
        }
      },
      {
        onSuccess: () => {
          toast.success(t('void.done'))
          onVoided()
          onDone()
        },
        onError: error => {
          const months = recordExportedMonthsOf(error)
          if (months !== null) {
            setExported(months)
            setRectificationProblem(false)
            setRefusal(null)
            return
          }
          const known = excludedSubjectRefusalOf(error)
          setRefusal(
            known !== null
              ? t(known.key as 'conflicts.purchase_record_voided')
              : error instanceof ApiError && error.status === HttpStatusCodes.FORBIDDEN
                ? // The second send, the rectification, asks for the fiscal permission in every store: its refusal says so
                  t(exported === null ? 'void.forbidden' : 'void.rectify.forbidden')
                : errorText(error)
          )
        },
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
      aria-label={t('void.title')}
    >
      <div className="bg-muted/50 flex flex-col gap-1 rounded-md border p-3 text-sm">
        <p className="font-medium">{t('void.effectTitle')}</p>
        <ul className="text-muted-foreground list-disc pl-5">
          <li>{t('void.effect.final')}</li>
          <li>{t('void.effect.invoice')}</li>
          <li>{t('void.effect.newKey')}</li>
        </ul>
      </div>
      <SelectField
        label={t('void.reason.label')}
        value={reason}
        fieldName={REASON_FIELD}
        disabled={voiding.isPending}
        problem={reasonProblem ? t('void.reason.required') : null}
        onChange={value => {
          setReason(value)
          setReasonProblem(false)
          setRefusal(null)
        }}
      >
        <option value="">{t('void.reason.none')}</option>
        {EXCLUDED_SUBJECT_VOID_REASONS.map(known => (
          <option key={known} value={known}>
            {t(`void.reasons.${known}`)}
          </option>
        ))}
      </SelectField>
      {exported === null ? null : (
        <div className="flex flex-col gap-3 rounded-md border p-3">
          <p role="alert" className="flex gap-2 text-sm">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>{t('void.rectify.notice', { months: monthsText(exported) })}</span>
          </p>
          <p className="text-muted-foreground text-sm">{t('void.rectify.who')}</p>
          <p className="text-muted-foreground text-sm">{t('void.rectify.effect')}</p>
          <SelectField
            label={t('void.rectify.reason.label')}
            value={rectification}
            fieldName={RECTIFICATION_FIELD}
            disabled={voiding.isPending}
            problem={rectificationProblem ? t('void.rectify.reason.required') : null}
            onChange={value => {
              setRectification(value)
              setRectificationProblem(false)
              setRefusal(null)
            }}
          >
            <option value="">{t('void.rectify.reason.none')}</option>
            {PURCHASE_RECTIFICATION_REASONS.map(known => (
              <option key={known} value={known}>
                {t(`void.rectify.reasons.${known}`)}
              </option>
            ))}
          </SelectField>
        </div>
      )}
      {refusal === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {refusal}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone} disabled={voiding.isPending}>
          {t('void.cancel')}
        </Button>
        <Button type="submit" variant="destructive" disabled={voiding.isPending}>
          {exported === null ? t('void.submit') : t('void.rectify.submit')}
        </Button>
      </div>
    </form>
  )
}
