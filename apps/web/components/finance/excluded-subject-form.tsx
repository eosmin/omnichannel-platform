'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react'

import { ExcludedSubjectLimits } from '@platform/core/domain'

import { excludedSubjectRefusalOf } from '../../lib/finance/excluded-subject-error'
import {
  AMOUNT_INPUT_MAX_LENGTH,
  bodyOf,
  type Draft,
  emptyDraft,
  type Field,
  Fields,
  figuresOf,
  newKey,
  type Problem,
  problemsOf,
  vatCentsOf
} from '../../lib/finance/excluded-subject-form'
import { PurchaseCodedFields } from '../../lib/finance/purchase-catalogs'
import { useCreateExcludedSubjectPurchase } from '../../lib/finance/use-excluded-subject-purchases'
import { useMoney } from '../../lib/finance/use-money'
import { usePurchaseProvider } from '../../lib/finance/use-purchase-provider'
import { useUnsavedChanges } from '../../lib/settings/unsaved-changes'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'

import { ExcludedSubjectCodedField } from './excluded-subject-coded-field'
import { ExcludedSubjectLinesEditor } from './excluded-subject-lines-editor'
import { ExcludedSubjectWarnings } from './excluded-subject-warnings'
import { QuietFieldProblems, TextField } from './fields'

// The capture of a purchase from an excluded subject. What the person types about the seller (a natural person) lives only in this component:
// no storage, no address, no log; the form is emptied the moment the purchase is saved, and what is left of the request is dropped when the
// page is left. The income tax withheld is shown (computed from the concepts) and never sent.
export function ExcludedSubjectForm({ storeId }: { storeId: string }): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject')
  const errorText = useErrorText()
  const money = useMoney()
  const guard = useSubmitGuard()
  const create = useCreateExcludedSubjectPurchase(storeId)
  // The lists the provider declares for the coded fields (none: the codes are typed)
  const provider = usePurchaseProvider(storeId)
  const form = useRef<HTMLFormElement>(null)
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(new Date()))
  // The problems of the shape found when sending, and what the api refused: both go away with the next edit
  const [problems, setProblems] = useState<Problem[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [refusal, setRefusal] = useState<{ text: string; field: Field | null } | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  const [savedTick, setSavedTick] = useState(0)
  const submitButton = useRef<HTMLButtonElement>(null)
  // Something was typed and not recorded: leaving the page asks first
  const [touched, setTouched] = useState(false)
  useUnsavedChanges(touched)
  // One key per attempt: a retry of the same content reuses it; any edit makes the next attempt another purchase
  const key = useRef<string | null>(null)

  const { reset } = create
  // Leaving the page drops the request that is left in memory (the mutation keeps the body until it is reset)
  useEffect(() => reset, [reset])

  // After a refusal is drawn the focus goes to the first field in error, or to the message when no field is named
  useEffect(() => {
    if (focusTick === 0) return
    const target =
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      form.current?.querySelector<HTMLElement>('[data-form-alert]')
    target?.focus()
  }, [focusTick])

  // The controls are off while it saves, so the browser drops the focus to the page: it goes back to the button that was pressed. Not a
  // field: the keyboard of a phone would open over what the saving said
  useEffect(() => {
    if (savedTick === 0) return
    const held = document.activeElement
    if (held === null || held === document.body) submitButton.current?.focus()
  }, [savedTick])

  const set = (patch: Partial<Draft>): void => {
    setWarnings([])
    setDraft(current => ({ ...current, ...patch }))
    setProblems([])
    setRefusal(null)
    setTouched(true)
    key.current = null
  }

  const problemOf = (field: Field, row: number | null = null): string | null => {
    const found = problems.find(problem => problem.field === field && problem.line === row)
    if (found !== undefined) return t(`problems.${found.code}`)
    return refusal !== null && refusal.field === field ? refusal.text : null
  }
  const linesProblem = problems.find(problem => problem.field === Fields.LINES)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const clock = new Date()
    const found = problemsOf(draft, clock)
    if (found.length > 0) {
      setProblems(found)
      setRefusal(null)
      setFocusTick(tick => tick + 1)
      return
    }
    key.current ??= newKey()
    const body = bodyOf(draft, key.current, clock)
    if (body === null) {
      // The schema of the api found what the checks of the form did not: say so, never do nothing
      setRefusal({ text: t('form.notSent'), field: null })
      setFocusTick(tick => tick + 1)
      return
    }
    if (!guard.enter()) return
    create.mutate(body, {
      onSuccess: saved => {
        toast.success(t('saved'))
        // Saved all the same: what nobody could check is said apart, on the screen until the form is edited again (a toast would be gone before it is read)
        setWarnings(saved.warnings)
        setDraft(emptyDraft(new Date()))
        setTouched(false)
        setProblems([])
        setRefusal(null)
        key.current = null
        reset()
        setSavedTick(tick => tick + 1)
      },
      onError: error => {
        const known = excludedSubjectRefusalOf(error)
        setRefusal({
          text:
            known !== null && t.has(known.key as 'saved')
              ? t(known.key as 'saved')
              : errorText(error),
          field: known?.field ?? null
        })
        setFocusTick(tick => tick + 1)
      },
      onSettled: guard.leave
    })
  }

  const { totalCents, incomeTaxCents } = figuresOf(draft)
  const vatCents = vatCentsOf(draft.vatWithheld) ?? 0
  const busy = create.isPending
  const alertText = refusal !== null && refusal.field === null ? refusal.text : null

  return (
    <QuietFieldProblems.Provider value={problems.length > 0}>
      <form
        ref={form}
        onSubmit={submit}
        noValidate
        autoComplete="off"
        aria-label={t('form.label')}
        className="flex flex-col gap-5"
      >
        <fieldset className="grid gap-3 sm:grid-cols-2" disabled={busy}>
          <legend className="mb-1 text-sm font-medium">{t('form.seller')}</legend>
          <ExcludedSubjectCodedField
            provider={provider}
            field={PurchaseCodedFields.SELLER_DOCUMENT_TYPE}
            label={t('fields.sellerDocumentType')}
            value={draft.sellerDocumentType}
            fieldName={Fields.SELLER_DOCUMENT_TYPE}
            problem={problemOf(Fields.SELLER_DOCUMENT_TYPE)}
            onChange={sellerDocumentType => set({ sellerDocumentType })}
          />
          <TextField
            label={t('fields.sellerDocumentNumber')}
            value={draft.sellerDocumentNumber}
            maxLength={ExcludedSubjectLimits.SELLER_DOCUMENT_MAX_LENGTH}
            personal
            fieldName={Fields.SELLER_DOCUMENT_NUMBER}
            problem={problemOf(Fields.SELLER_DOCUMENT_NUMBER)}
            onChange={sellerDocumentNumber => set({ sellerDocumentNumber })}
          />
          <div className="sm:col-span-2">
            <TextField
              label={t('fields.sellerName')}
              value={draft.sellerName}
              maxLength={ExcludedSubjectLimits.SELLER_NAME_MAX_LENGTH}
              personal
              fieldName={Fields.SELLER_NAME}
              problem={problemOf(Fields.SELLER_NAME)}
              onChange={sellerName => set({ sellerName })}
            />
          </div>
        </fieldset>

        <fieldset className="grid gap-3 sm:grid-cols-2" disabled={busy}>
          <legend className="mb-1 text-sm font-medium">{t('form.document')}</legend>
          <TextField
            label={t('fields.purchasedOn')}
            type="date"
            value={draft.purchasedOn}
            fieldName={Fields.PURCHASED_ON}
            problem={problemOf(Fields.PURCHASED_ON)}
            onChange={purchasedOn => set({ purchasedOn })}
          />
          <TextField
            label={t('fields.vatWithheld')}
            value={draft.vatWithheld}
            hint={t('fields.vatWithheldHint')}
            inputMode="decimal"
            maxLength={AMOUNT_INPUT_MAX_LENGTH}
            fieldName={Fields.VAT_WITHHELD}
            problem={problemOf(Fields.VAT_WITHHELD)}
            onChange={vatWithheld => set({ vatWithheld })}
          />
          <TextField
            label={t('fields.documentSeries')}
            value={draft.documentSeries}
            hint={t('fields.electronicHint')}
            maxLength={ExcludedSubjectLimits.SERIES_MAX_LENGTH}
            autoCapitalize="characters"
            fieldName={Fields.DOCUMENT_SERIES}
            problem={problemOf(Fields.DOCUMENT_SERIES)}
            onChange={documentSeries => set({ documentSeries })}
          />
          <TextField
            label={t('fields.generationCode')}
            value={draft.generationCode}
            maxLength={ExcludedSubjectLimits.CODE_MAX_LENGTH}
            autoCapitalize="characters"
            fieldName={Fields.GENERATION_CODE}
            problem={problemOf(Fields.GENERATION_CODE)}
            onChange={generationCode => set({ generationCode })}
          />
        </fieldset>

        <fieldset className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" disabled={busy}>
          <legend className="mb-1 text-sm font-medium">{t('form.classification')}</legend>
          <ExcludedSubjectCodedField
            provider={provider}
            field={PurchaseCodedFields.OPERATION_TYPE}
            label={t('fields.operationType')}
            value={draft.operationType}
            fieldName={Fields.OPERATION_TYPE}
            problem={problemOf(Fields.OPERATION_TYPE)}
            onChange={operationType => set({ operationType })}
          />
          <ExcludedSubjectCodedField
            provider={provider}
            field={PurchaseCodedFields.EXPENSE_CLASS}
            label={t('fields.expenseClass')}
            value={draft.expenseClass}
            fieldName={Fields.EXPENSE_CLASS}
            problem={problemOf(Fields.EXPENSE_CLASS)}
            onChange={expenseClass => set({ expenseClass })}
          />
          <ExcludedSubjectCodedField
            provider={provider}
            field={PurchaseCodedFields.SECTOR}
            label={t('fields.sector')}
            value={draft.sector}
            fieldName={Fields.SECTOR}
            problem={problemOf(Fields.SECTOR)}
            onChange={sector => set({ sector })}
          />
          <ExcludedSubjectCodedField
            provider={provider}
            field={PurchaseCodedFields.COST_TYPE}
            label={t('fields.costType')}
            value={draft.costType}
            fieldName={Fields.COST_TYPE}
            problem={problemOf(Fields.COST_TYPE)}
            onChange={costType => set({ costType })}
          />
        </fieldset>

        <section className="flex flex-col gap-2" aria-labelledby="xs-lines-title">
          <h2 id="xs-lines-title" className="text-sm font-medium">
            {t('form.lines')}
          </h2>
          <ExcludedSubjectLinesEditor
            lines={draft.lines}
            disabled={busy}
            problemOf={(field, row) => problemOf(field, row)}
            onChange={lines => set({ lines })}
          />
          {linesProblem === undefined ? null : (
            <p
              tabIndex={-1}
              data-form-alert=""
              className="text-destructive text-sm"
              data-testid="xs-lines-problem"
            >
              {t(`problems.${linesProblem.code}`)}
            </p>
          )}
        </section>

        <dl
          className="bg-muted/50 grid gap-1 rounded-md border p-3 text-sm sm:grid-cols-3"
          data-testid="xs-figures"
        >
          <div>
            <dt className="text-muted-foreground">{t('figures.total')}</dt>
            <dd className="font-medium">{money(totalCents)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('figures.incomeTax')}</dt>
            <dd className="font-medium" aria-live="polite" data-testid="xs-income-tax">
              {money(incomeTaxCents)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('figures.vat')}</dt>
            <dd className="font-medium">{money(vatCents)}</dd>
          </div>
        </dl>
        <p className="text-muted-foreground text-xs">{t('figures.incomeTaxNote')}</p>

        <ExcludedSubjectWarnings codes={warnings} />
        {alertText === null ? null : (
          <p
            role="alert"
            tabIndex={-1}
            data-form-alert=""
            className="text-destructive text-sm"
            data-testid="xs-refusal"
          >
            {alertText}
          </p>
        )}
        {problems.length > 0 ? (
          <p role="alert" className="text-destructive text-sm">
            {t('form.fixProblems', { count: problems.length })}
          </p>
        ) : null}
        <div className="flex justify-end">
          <Button ref={submitButton} type="submit" disabled={busy}>
            {busy ? t('form.saving') : t('form.save')}
          </Button>
        </div>
      </form>
    </QuietFieldProblems.Provider>
  )
}
