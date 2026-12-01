'use client'

import { useTranslations } from 'next-intl'
import { type FormEvent, type ReactElement, useEffect, useState } from 'react'

import { requestMagicLink } from '@platform/api-client'

import { apiClient } from '../../lib/api'
import { errorCodeOf } from '../../lib/error-message'
import { resetDraftIndex } from '../../lib/inbox/composer-draft-index'
import { clearComposerDrafts } from '../../lib/inbox/composer-drafts'
import { isSessionExpiredReason } from '../../lib/session-return'
import { useCodeText } from '../../lib/use-error-text'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'

type Step = { name: 'form'; errorCode: string | null } | { name: 'sending' } | { name: 'sent' }

export function LoginForm(): ReactElement {
  const t = useTranslations()
  const codeText = useCodeText()
  const [email, setEmail] = useState('')
  const [step, setStep] = useState<Step>({ name: 'form', errorCode: null })
  const [expired, setExpired] = useState(false)
  // Arriving here means no session: whatever was being written in this tab does not wait for the next person
  useEffect(() => {
    clearComposerDrafts(window.sessionStorage)
    resetDraftIndex()
    // Read after the page is drawn: the server renders the same text for everyone
    setExpired(isSessionExpiredReason(window.location.search))
  }, [])

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault()
    setStep({ name: 'sending' })
    try {
      await requestMagicLink(apiClient, email.trim())
      setStep({ name: 'sent' })
    } catch (error) {
      setStep({ name: 'form', errorCode: errorCodeOf(error) })
    }
  }

  if (step.name === 'sent') {
    return (
      <div className="flex flex-col gap-4" role="status">
        <h1 className="text-2xl font-semibold">{t('login.sentTitle')}</h1>
        <p className="text-muted-foreground">{t('login.sentBody', { email: email.trim() })}</p>
        <Button variant="outline" onClick={() => setStep({ name: 'form', errorCode: null })}>
          {t('login.useAnother')}
        </Button>
      </div>
    )
  }

  const sending = step.name === 'sending'
  const errorCode = step.name === 'form' ? step.errorCode : null
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={event => {
        void submit(event)
      }}
    >
      <h1 className="text-2xl font-semibold">{t('login.title')}</h1>
      {expired && (
        <p role="status" className="text-sm font-medium">
          {t('login.expired')}
        </p>
      )}
      <p className="text-muted-foreground">{t('login.body')}</p>
      <div className="flex flex-col gap-2">
        <Label htmlFor="email">{t('login.emailLabel')}</Label>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          aria-invalid={errorCode !== null}
          aria-describedby={errorCode === null ? undefined : 'login-error'}
          onChange={event => setEmail(event.target.value)}
        />
        {errorCode !== null && (
          <p id="login-error" role="alert" className="text-destructive text-sm">
            {codeText(errorCode)}
          </p>
        )}
      </div>
      <Button type="submit" disabled={sending}>
        {sending ? t('login.sending') : t('login.submit')}
      </Button>
    </form>
  )
}
