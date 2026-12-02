'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useId, useRef, useState } from 'react'

import { ApiError } from '@platform/api-client'
import { createDsrSellerRequestSchema, DsrSellerLimits } from '@platform/core/domain'
import { ClientErrorCodes, HttpStatusCodes } from '@platform/core/errors'

import { PurchaseCodedFields, purchaseCatalogOf } from '../../lib/finance/purchase-catalogs'
import { useCreateDsrSellerRequest } from '../../lib/finance/use-dsr-seller'
import { usePurchaseProvider } from '../../lib/finance/use-purchase-provider'
import { useSubmitGuard } from '../../lib/submit-guard'
import { toast } from '../../lib/toast'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'

import { SelectField, TextField } from './fields'

const FIELDS = {
  TYPE: 'seller-document-type',
  NUMBER: 'seller-document-number',
  PROOF: 'identity-proof'
} as const
// The refusals that leave the form as it was typed: by their code, not by the bare status (a 404 of another cause is not one of them)
const KEPT_AFTER: readonly string[] = [
  ClientErrorCodes.PERMISSION_DENIED,
  // The seller has no purchase: the one 404 this form can get (the routes by id, with RESOURCE_NOT_FOUND, are not called from it)
  ClientErrorCodes.DSR_SELLER_NOT_FOUND
]
type Problems = Partial<Record<(typeof FIELDS)[keyof typeof FIELDS], true>>

// Opens the request of a seller for their data. The type and the number of the document and the proof of identity are the data of a natural
// person who is neither a customer nor a user: they live in this component's state only, the browser neither remembers nor corrects them, they
// are never written to storage, to the address or to a log, and they are wiped when the request is made, when the form unmounts and when the
// store changes (the page remounts it). They are never shown back: the answer carries none of them.
export function DsrSellerOpenForm({ storeId }: { storeId: string }): ReactElement {
  const t = useTranslations('finance.dsrSeller.open')
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const countId = useId()
  const creating = useCreateDsrSellerRequest(storeId)
  // The kinds of document the purchases keep, by the list of the store's fiscal provider: the index finds a seller by that code, so it is chosen,
  // not typed (a code of another list finds nobody). Without the list (no permission to read it, no issuer) it is typed, as before.
  const kinds = purchaseCatalogOf(
    usePurchaseProvider(storeId),
    PurchaseCodedFields.SELLER_DOCUMENT_TYPE
  )
  const [documentType, setDocumentType] = useState('')
  const [documentNumber, setDocumentNumber] = useState('')
  const [identityProof, setIdentityProof] = useState('')
  const [problems, setProblems] = useState<Problems>({})
  const [refusal, setRefusal] = useState<string | null>(null)
  const form = useRef<HTMLFormElement>(null)
  const { reset } = creating
  // Whatever the mutation holds is forgotten with the form
  useEffect(() => reset, [reset])
  // A page that is left (or kept by the browser to come back to with the back button) keeps nothing of what was typed
  useEffect(() => {
    const leave = (): void => {
      setDocumentType('')
      setDocumentNumber('')
      setIdentityProof('')
      reset()
    }
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [reset])

  const wipe = (): void => {
    setDocumentType('')
    setDocumentNumber('')
    setIdentityProof('')
  }
  const focus = (field: string): void =>
    form.current?.querySelector<HTMLElement>(`[data-field="${field}"]`)?.focus()

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    // With a list, only a code of the list is sent: a code typed before the list arrived is not one the index can find
    const listed = kinds === null || kinds.some(option => option.code === documentType)
    const parsed = createDsrSellerRequestSchema.safeParse({
      documentType: listed ? documentType : '',
      documentNumber,
      identityProof
    })
    if (!parsed.success) {
      const found: Problems = {}
      for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (key === 'documentType') found[FIELDS.TYPE] = true
        if (key === 'documentNumber') found[FIELDS.NUMBER] = true
        if (key === 'identityProof') found[FIELDS.PROOF] = true
      }
      setProblems(found)
      // What the api said of the last send is not about this one
      setRefusal(null)
      focus(found[FIELDS.TYPE] ? FIELDS.TYPE : found[FIELDS.NUMBER] ? FIELDS.NUMBER : FIELDS.PROOF)
      return
    }
    if (!guard.enter()) return
    setProblems({})
    setRefusal(null)
    creating.mutate(parsed.data, {
      onSuccess: () => {
        wipe()
        toast.success(t('done'))
      },
      onError: error => {
        // After a refusal that did nothing and that asking again can fix (no permission, or no purchase of that seller) the form keeps what was
        // typed: the proof is a text of 10 to 500 characters and it would be written again for nothing. It lives in this state only, as it did
        // before it was sent. After any other refusal nothing typed is kept: the proof and the number are typed again.
        if (!(error instanceof ApiError && KEPT_AFTER.includes(error.code))) wipe()
        setRefusal(
          error instanceof ApiError && error.status === HttpStatusCodes.TOO_MANY_REQUESTS
            ? t('tooMany')
            : errorText(error, { allOf: true })
        )
      },
      // The mutation (and the variables it holds: the number and the proof) is dropped from the cache the moment it ends, mounted or not
      onSettled: () => {
        guard.leave()
        reset()
      }
    })
  }

  return (
    <form
      ref={form}
      onSubmit={submit}
      noValidate
      autoComplete="off"
      className="flex max-w-xl flex-col gap-3 rounded-md border p-4"
      aria-labelledby="dsr-seller-open-title"
    >
      <h2 id="dsr-seller-open-title" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-muted-foreground text-sm">{t('description')}</p>
      {kinds === null ? (
        <TextField
          label={t('documentType.label')}
          hint={t('documentType.hint')}
          value={documentType}
          fieldName={FIELDS.TYPE}
          maxLength={DsrSellerLimits.DOCUMENT_TYPE_MAX_LENGTH}
          inputMode="numeric"
          personal
          disabled={creating.isPending}
          problem={problems[FIELDS.TYPE] ? t('documentType.invalid') : null}
          onChange={setDocumentType}
        />
      ) : (
        <SelectField
          label={t('documentType.label')}
          hint={t('documentType.listHint')}
          value={kinds.some(option => option.code === documentType) ? documentType : ''}
          fieldName={FIELDS.TYPE}
          disabled={creating.isPending}
          problem={problems[FIELDS.TYPE] ? t('documentType.required') : null}
          onChange={setDocumentType}
        >
          <option value="">{t('documentType.choose')}</option>
          {kinds.map(option => (
            <option key={option.code} value={option.code}>
              {option.label}
            </option>
          ))}
        </SelectField>
      )}
      <TextField
        label={t('documentNumber.label')}
        value={documentNumber}
        fieldName={FIELDS.NUMBER}
        maxLength={DsrSellerLimits.DOCUMENT_NUMBER_MAX_LENGTH}
        personal
        disabled={creating.isPending}
        problem={problems[FIELDS.NUMBER] ? t('documentNumber.invalid') : null}
        onChange={setDocumentNumber}
      />
      <TextField
        label={t('identityProof.label')}
        hint={t('identityProof.hint', {
          min: DsrSellerLimits.IDENTITY_PROOF_MIN_LENGTH,
          max: DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH
        })}
        value={identityProof}
        fieldName={FIELDS.PROOF}
        maxLength={DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH}
        personal
        disabled={creating.isPending}
        problem={
          problems[FIELDS.PROOF]
            ? t('identityProof.invalid', {
                min: DsrSellerLimits.IDENTITY_PROOF_MIN_LENGTH,
                max: DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH
              })
            : null
        }
        alsoDescribedBy={countId}
        onChange={setIdentityProof}
      />
      <p id={countId} className="text-muted-foreground text-sm">
        {t('identityProof.count', {
          count: identityProof.length,
          max: DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH
        })}
      </p>
      {/* Said once, when the limit is reached: not on every key */}
      {identityProof.length >= DsrSellerLimits.IDENTITY_PROOF_MAX_LENGTH ? (
        <p role="status" className="sr-only">
          {t('identityProof.limit')}
        </p>
      ) : null}
      {refusal === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {refusal}
        </p>
      )}
      <div>
        <Button type="submit" disabled={creating.isPending}>
          {creating.isPending ? t('submitting') : t('submit')}
        </Button>
      </div>
    </form>
  )
}
