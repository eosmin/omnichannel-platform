'use client'

import { Plus, Trash2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type ReactElement, useEffect, useRef } from 'react'

import {
  EXCLUDED_SUBJECT_LINE_KINDS,
  type ExcludedSubjectLineKind,
  ExcludedSubjectLimits
} from '@platform/core/domain'

import {
  AMOUNT_INPUT_MAX_LENGTH,
  emptyLine,
  Fields,
  type LineDraft
} from '../../lib/finance/excluded-subject-form'
import { Button } from '../ui/button'

import { SelectField, TextField } from './fields'

// The concepts of the purchase: what was bought and what was paid for each, as a good or as a service (the income tax is withheld on the
// services only). Every control is a native one, so the keyboard reaches all of it: a row is a fieldset with its own name, "add" puts the
// focus on the description of the new row, and "remove" on the one that stays at its place.
export function ExcludedSubjectLinesEditor({
  lines,
  disabled,
  problemOf,
  onChange
}: {
  lines: LineDraft[]
  disabled: boolean
  // The text of the problem of a field of a row, or null
  problemOf: (
    field: typeof Fields.LINE_DESCRIPTION | typeof Fields.LINE_AMOUNT,
    row: number
  ) => string | null
  onChange: (lines: LineDraft[]) => void
}): ReactElement {
  const t = useTranslations('finance.purchases.excludedSubject')
  const root = useRef<HTMLDivElement>(null)
  // The control that takes the focus after the rows changed (a name of `data-field`)
  const focusNext = useRef<string | null>(null)
  useEffect(() => {
    const name = focusNext.current
    if (name === null) return
    focusNext.current = null
    root.current?.querySelector<HTMLElement>(`[data-field="${name}"]`)?.focus()
  }, [lines.length])

  const patch = (index: number, change: Partial<LineDraft>): void => {
    onChange(lines.map((line, at) => (at === index ? { ...line, ...change } : line)))
  }

  return (
    <div ref={root} className="flex flex-col gap-3">
      {lines.map((line, index) => (
        <fieldset
          key={line.rowId}
          className="grid gap-3 rounded-md border p-3 sm:grid-cols-[1fr_10rem_9rem_auto] sm:items-start"
          disabled={disabled}
        >
          <legend className="px-1 text-sm font-medium">
            {t('lines.legend', { n: index + 1 })}
          </legend>
          <TextField
            label={t('lines.description')}
            value={line.description}
            maxLength={ExcludedSubjectLimits.DESCRIPTION_MAX_LENGTH}
            fieldName={`${Fields.LINE_DESCRIPTION}-${String(index)}`}
            problem={problemOf(Fields.LINE_DESCRIPTION, index)}
            onChange={description => patch(index, { description })}
          />
          <SelectField
            label={t('lines.kind')}
            value={line.kind}
            onChange={kind => patch(index, { kind: kind as ExcludedSubjectLineKind })}
          >
            {EXCLUDED_SUBJECT_LINE_KINDS.map(kind => (
              <option key={kind} value={kind}>
                {t(`lines.kinds.${kind}`)}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('lines.amount')}
            value={line.amount}
            inputMode="decimal"
            maxLength={AMOUNT_INPUT_MAX_LENGTH}
            fieldName={`${Fields.LINE_AMOUNT}-${String(index)}`}
            problem={problemOf(Fields.LINE_AMOUNT, index)}
            onChange={amount => patch(index, { amount })}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="sm:mt-6"
            disabled={lines.length === 1}
            aria-label={t('lines.remove', { n: index + 1 })}
            onClick={() => {
              focusNext.current = `${Fields.LINE_DESCRIPTION}-${String(Math.max(0, index - 1))}`
              onChange(lines.filter((_, at) => at !== index))
            }}
          >
            <Trash2 aria-hidden />
          </Button>
        </fieldset>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        disabled={disabled || lines.length >= ExcludedSubjectLimits.MAX_LINES}
        onClick={() => {
          focusNext.current = `${Fields.LINE_DESCRIPTION}-${String(lines.length)}`
          onChange([...lines, emptyLine()])
        }}
      >
        <Plus aria-hidden />
        {t('lines.add')}
      </Button>
    </div>
  )
}
