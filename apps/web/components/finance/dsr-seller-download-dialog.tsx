'use client'

import { Download } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useEffect, useRef, useState } from 'react'

import type { DsrSellerExportDownloadView } from '@platform/api-client'

import { useDsrSellerExportDownload } from '../../lib/finance/use-dsr-seller'
import { useSubmitGuard } from '../../lib/submit-guard'
import { useErrorText } from '../../lib/use-error-text'
import { CopyButton } from '../settings/copy-button'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

// The file of a request for a seller's data, encrypted, and its password. Asking for it is its own action (each ask is audited and signs a new
// link of a few minutes), so the dialog opens on a button and not on the answer. The dialog does not keep the password: it lives in the state of
// this component only (never storage, the cache, the address or the history; the person's own clipboard only when they press copy, and it stays
// there after the dialog closes), the mutation drops it as soon as it ends, and it is cleared when
// the page is left or the dialog closes. Asking again (until the file expires) signs a new link and gives the same password. The reviewer gives it to the seller by a channel other than the one that carries the link.
export function DsrSellerDownloadDialog({
  storeId,
  requestId,
  day,
  onOpenChange
}: {
  storeId: string
  requestId: string
  day: string
  onOpenChange: (open: boolean) => void
}): ReactElement {
  const t = useTranslations('finance.dsrSeller.download')
  const format = useFormatter()
  const errorText = useErrorText()
  const guard = useSubmitGuard()
  const ask = useDsrSellerExportDownload(storeId)
  const { reset } = ask
  const [file, setFile] = useState<DsrSellerExportDownloadView | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const ready = useRef<HTMLDivElement>(null)
  const waiting = useRef<HTMLDivElement>(null)
  // The ask in flight: leaving stops waiting for it, so that no password arrives for a screen that is gone. The api may already have
  // done it (and written it down in the audit log): asking again is safe, it gives the same password
  const running = useRef<AbortController | null>(null)

  // Leaving the page (or the back button finding it again) never shows the password a second time; closing the dialog unmounts this
  // component, and the state goes with it
  useEffect(() => {
    const leave = (): void => {
      running.current?.abort()
      setFile(null)
      setRefusal(null)
      // A reset in flight detaches the callbacks that release the guard: it is released here too, or the form comes back stuck
      guard.leave()
      reset()
    }
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      running.current?.abort()
      reset()
    }
  }, [reset, guard])

  // The button that was pressed leaves with the form: the focus goes to the link, the next thing to do
  useEffect(() => {
    if (file !== null) ready.current?.querySelector('a')?.focus()
  }, [file])

  const submit = (): void => {
    if (!guard.enter()) return
    setRefusal(null)
    const controller = new AbortController()
    running.current = controller
    // The pressed button turns off while it waits: the focus stays in the dialog, and not on a button (a second or held Enter would press it)
    waiting.current?.focus()
    ask.mutate(
      { requestId, signal: controller.signal },
      {
        onSuccess: answer => setFile(answer),
        onError: error => setRefusal(errorText(error, { allOf: true })),
        onSettled: () => {
          guard.leave()
          // The answer lives in the state now: the mutation keeps nothing of it
          reset()
        }
      }
    )
  }

  // The dialog can always be left: an api that never answers must not hold the person in it
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { day })}</DialogDescription>
        </DialogHeader>
        {file === null ? (
          <div ref={waiting} tabIndex={-1} className="flex flex-col gap-3 outline-none">
            <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
              <li>{t('effects.audit')}</li>
              <li>{t('effects.password')}</li>
            </ul>
            {refusal === null ? null : (
              <p role="alert" className="text-destructive text-sm">
                {refusal}
              </p>
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t('cancel')}
              </Button>
              <Button type="button" disabled={ask.isPending} busy={ask.isPending} onClick={submit}>
                {t('submit')}
              </Button>
            </div>
          </div>
        ) : (
          <div ref={ready} className="flex flex-col gap-3" data-testid="dsr-seller-download-ready">
            <p className="text-sm">
              {t('linkHint', { minutes: Math.max(1, Math.round(file.expiresInSeconds / 60)) })}
            </p>
            <Button asChild>
              <a href={file.url} download={file.filename} rel="noopener noreferrer">
                <Download aria-hidden="true" />
                {t('link')}
              </a>
            </Button>
            <div className="flex flex-col gap-1">
              <span id="dsr-seller-password-label" className="text-sm font-medium">
                {t('password')}
              </span>
              <textarea
                readOnly
                rows={3}
                aria-labelledby="dsr-seller-password-label"
                value={file.password}
                autoComplete="off"
                spellCheck={false}
                className="bg-muted resize-none rounded-md px-3 py-2 font-mono text-sm break-all select-all"
                data-testid="dsr-seller-password"
              />
              <div className="self-start">
                <CopyButton text={file.password} label={t('password')} />
              </div>
              <span className="text-muted-foreground text-xs">{t('passwordHint')}</span>
            </div>
            <p className="text-muted-foreground text-xs">
              {t('fileExpires', {
                day: format.dateTime(new Date(file.fileExpiresAt), { dateStyle: 'medium' })
              })}
            </p>
            <div className="flex justify-end">
              <Button type="button" onClick={() => onOpenChange(false)}>
                {t('done')}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
