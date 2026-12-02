'use client'

import { createContext, type ReactElement, type ReactNode, useContext, useId } from 'react'

import { SELECT_CLASS } from '../ui/field-classes'
import { Input } from '../ui/input'
import { Label } from '../ui/label'

// A long form says once, in its own summary, that fields are wrong: inside this, the problem of a field is not announced by itself (it is
// still joined to its control, and read with it)
export const QuietFieldProblems = createContext(false)

// The ids a control is described by, or none
const describedBy = (...ids: (string | false | undefined)[]): string | undefined =>
  ids.filter(Boolean).join(' ') || undefined

// The two fields of the finance forms: a label, the control, a hint and the problem, joined for a screen reader
export function TextField({
  label,
  value,
  onChange,
  problem = null,
  hint,
  maxLength,
  disabled = false,
  inputMode,
  autoCapitalize,
  type = 'text',
  personal = false,
  fieldName,
  alsoDescribedBy
}: {
  label: string
  value: string
  onChange: (value: string) => void
  problem?: string | null
  hint?: string
  maxLength?: number
  disabled?: boolean
  inputMode?: 'numeric' | 'decimal' | 'text'
  autoCapitalize?: string
  // A day is picked with the browser's own control on a phone; the value is always 'YYYY-MM-DD'
  type?: 'text' | 'date'
  // The name or the document of a person: the browser neither remembers it nor corrects it
  personal?: boolean
  // Names the control for the code that moves the focus to it (never shown)
  fieldName?: string
  // The id of a text outside the field that also speaks about it (a counter)
  alsoDescribedBy?: string
}): ReactElement {
  const id = useId()
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        inputMode={inputMode}
        autoCapitalize={autoCapitalize}
        data-field={fieldName}
        {...(personal ? { autoComplete: 'off', autoCorrect: 'off', spellCheck: false } : {})}
        aria-invalid={problem !== null}
        aria-describedby={describedBy(
          hint !== undefined && `${id}-hint`,
          problem !== null && `${id}-error`,
          alsoDescribedBy
        )}
        onChange={event => onChange(event.target.value)}
      />
      <FieldNote id={id} hint={hint} problem={problem} />
    </div>
  )
}

export function SelectField({
  label,
  value,
  onChange,
  children,
  problem = null,
  hint,
  disabled = false,
  fieldName
}: {
  label: string
  value: string
  onChange: (value: string) => void
  children: ReactNode
  problem?: string | null
  hint?: string
  disabled?: boolean
  fieldName?: string
}): ReactElement {
  const id = useId()
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        data-field={fieldName}
        className={SELECT_CLASS}
        value={value}
        disabled={disabled}
        aria-invalid={problem !== null}
        aria-describedby={describedBy(
          hint !== undefined && `${id}-hint`,
          problem !== null && `${id}-error`
        )}
        onChange={event => onChange(event.target.value)}
      >
        {children}
      </select>
      <FieldNote id={id} hint={hint} problem={problem} />
    </div>
  )
}

function FieldNote({
  id,
  hint,
  problem
}: {
  id: string
  hint?: string
  problem: string | null
}): ReactElement {
  const quiet = useContext(QuietFieldProblems)
  return (
    <>
      {hint === undefined ? null : (
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
      {problem === null ? null : (
        <p
          id={`${id}-error`}
          role={quiet ? undefined : 'alert'}
          className="text-destructive text-sm"
        >
          {problem}
        </p>
      )}
    </>
  )
}
