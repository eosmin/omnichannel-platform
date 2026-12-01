'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useEffect, useRef, useState } from 'react'

import type { FinancePostingView } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'
import { FinancePostingFailureReason } from '@platform/core/domain'

import { useFinancePostings, useRetryFinancePosting } from '../../lib/finance/use-finance'
import { toast } from '../../lib/toast'
import { type Translate, useCodeText, useErrorText } from '../../lib/use-error-text'
import { useStore } from '../providers/store-context'
import { Button } from '../ui/button'

import { DismissPostingDialog } from './dismiss-posting-dialog'

// The events the books could not post (TDD_18 §4.2, E-failures): each says what it was and why, and can be tried again once the
// cause is fixed (a role without an account, a closed period). Nothing is hidden: a sale that is not in the books is listed here.
export function PostingsPanel(): ReactElement | null {
  const t = useTranslations('finance.postings')
  const { storeId } = useStore()
  const postings = useFinancePostings(storeId, true)
  const title = useRef<HTMLHeadingElement>(null)
  const [dismissals, setDismissals] = useState(0)
  // The row of a dismissed failure goes away with its dialog, and the dialog hands the focus back to a button that is gone. The
  // focus is set after that (a timer queued once the row has unmounted), so it lands on the title and not on the page.
  useEffect(() => {
    if (dismissals === 0) return undefined
    const timer = setTimeout(() => title.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [dismissals])
  if (postings.isError) return <p className="text-muted-foreground text-sm">{t('failed')}</p>
  if (postings.data === undefined) return null
  return (
    <section className="flex flex-col gap-2" aria-labelledby="finance-postings-title">
      <h2 id="finance-postings-title" ref={title} tabIndex={-1} className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-muted-foreground text-sm">{t('description')}</p>
      {postings.data.data.length === 0 ? (
        <p className="text-muted-foreground text-sm" data-testid="finance-postings-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="finance-postings">
          {postings.data.data.map(posting => (
            <PostingRow
              key={posting.id}
              posting={posting}
              onDismissed={() => setDismissals(count => count + 1)}
            />
          ))}
          {postings.data.hasMore ? (
            <li className="text-muted-foreground px-4 py-2 text-xs">{t('more')}</li>
          ) : null}
        </ul>
      )}
    </section>
  )
}

function PostingRow({
  posting,
  onDismissed
}: {
  posting: FinancePostingView
  onDismissed: () => void
}): ReactElement {
  const t = useTranslations('finance.postings')
  const format = useFormatter()
  const codeText = useCodeText()
  const errorText = useErrorText()
  const { storeId, can } = useStore()
  const retry = useRetryFinancePosting(storeId)
  const [dismissing, setDismissing] = useState(false)
  // The reason is a code the server sends: its key is computed, so it is read through the loose translator
  const loose = t as unknown as Translate
  // The kind of event and its source are said in words (a code of the books is never shown); the first characters of the source tell
  // two failures of one kind apart, for the eye and for a reader of the screen
  const words = (group: 'kinds' | 'sources', code: string): string =>
    loose.has(`${group}.${code}`) ? loose(`${group}.${code}`) : loose(`${group}.unknown`)
  const event = t('event', {
    kind: words('kinds', posting.eventKind),
    source: words('sources', posting.sourceType),
    ref: posting.sourceId.slice(0, 8)
  })
  // Only the failure of a refunded payment can be left as it is, and only by whoever books by hand (the api checks both); trying it
  // again can never post it, so it has no retry
  const refunded = posting.reason === (FinancePostingFailureReason.PAYMENT_REFUNDED as string)
  const dismissible = refunded && can(ClientPermissions.FINANCE_POST_MANUAL)
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{event}</span>
        <span className="text-destructive text-sm">
          {loose.has(`reasons.${posting.reason}`)
            ? loose(`reasons.${posting.reason}`)
            : codeText(posting.reason)}
        </span>
        <span className="text-muted-foreground text-xs">
          {t('attempts', { count: posting.attempts })} ·{' '}
          {format.dateTime(new Date(posting.updatedAt), {
            dateStyle: 'medium',
            timeStyle: 'short'
          })}
        </span>
      </div>
      <div className="flex gap-2">
        {refunded ? null : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={retry.isPending}
            onClick={() =>
              retry.mutate(posting.id, {
                onSuccess: () => toast.success(t('queued')),
                onError: error => toast.error(errorText(error))
              })
            }
          >
            {t('retry')}
          </Button>
        )}
        {dismissible ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={t('dismiss.action', { event })}
              onClick={() => setDismissing(true)}
            >
              {t('dismiss.button')}
            </Button>
            <DismissPostingDialog
              failureId={posting.id}
              event={event}
              open={dismissing}
              onOpenChange={setDismissing}
              onDismissed={onDismissed}
            />
          </>
        ) : null}
      </div>
    </li>
  )
}
