'use client'

import { Download } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { type ReactElement, useEffect, useRef, useState } from 'react'

import type { DsrSellerExportDownloadView } from '@platform/api-client'

import { useDsrSellerExportDownload } from '../../lib/finance/use-dsr-seller'
import { useSubmitGuard } from '../../lib/submit-guard'
import { useErrorText } from '../../lib/use-error-text'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'

// The file of a request for a seller's data, encrypted, and its password. Asking for it is its own action (each ask is audited and signs a new
// link of a few minutes), so the dialog opens on a button and not on the answer. The dialog does not keep the password: it lives in the state of
// this component only (never storage, the cache, the address or the history), the mutation drops it as soon as it ends, and it is cleared when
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

  // Leaving the page (or the back button finding it again) never shows the password a second time; closing the dialog unmounts this
  // component, and the state goes with it
  useEffect(() => {
    const leave = (): void => {
      setFile(null)
      setRefusal(null)
      // A reset in flight detaches the callbacks that release the guard: it is released here too, or the form comes back stuck
      guard.leave()
      reset()
    }
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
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
    ask.mutate(requestId, {
      onSuccess: answer => setFile(answer),
      onError: error => setRefusal(errorText(error, { allOf: true })),
      onSettled: () => {
        guard.leave()
        // The answer lives in the state now: the mutation keeps nothing of it
        reset()
      }
    })
  }

  return (
    <Dialog open onOpenChange={next => (next || !ask.isPending ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { day })}</DialogDescription>
        </DialogHeader>
        {file === null ? (
          <div className="flex flex-col gap-3">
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
              <Button
                type="button"
                variant="outline"
                disabled={ask.isPending}
                onClick={() => onOpenChange(false)}
              >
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
              <input
                readOnly
                aria-labelledby="dsr-seller-password-label"
                value={file.password}
                autoComplete="off"
                spellCheck={false}
                className="bg-muted rounded-md px-3 py-2 font-mono text-sm select-all"
                data-testid="dsr-seller-password"
              />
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
