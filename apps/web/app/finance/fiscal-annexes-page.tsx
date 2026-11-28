'use client'

import { Download } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { type ReactElement, useId, useMemo, useState } from 'react'

import { AppPaths } from '@platform/api-client'
import { ClientPermissions } from '@platform/core/auth'

import { AnnexFailed, AnnexSaved } from '../../components/fiscal/annex-result'
import { FiscalGate } from '../../components/fiscal/fiscal-gate'
import { useStore } from '../../components/providers/store-context'
import { LoadFailed, PageLoading, PermissionDenied } from '../../components/settings/states'
import { Button } from '../../components/ui/button'
import { SELECT_CLASS } from '../../components/ui/field-classes'
import { Label } from '../../components/ui/label'
import { annexFailureOf } from '../../lib/fiscal/annex-error'
import {
  ANNEX_MONTHS,
  annexProblem,
  annexYears,
  defaultAnnexMonth
} from '../../lib/fiscal/annex-form'
import { useFiscalIssuer, useFiscalProviders } from '../../lib/fiscal/use-fiscal'
import { useFiscalAnnex } from '../../lib/fiscal/use-fiscal-annex'

// Finance → Annexes of the monthly return: the files the tax authority loads, of one month, saved on the computer of the person. The
// api asks for the fiscal documents and the two permissions of the financial files, and reads the documents of every store; the screen
// only keeps from asking what the person visibly cannot take, and says what the api says when it refuses.
export function FiscalAnnexesPage(): ReactElement {
  return <FiscalGate>{() => <Annexes />}</FiscalGate>
}

function Annexes(): ReactElement {
  const t = useTranslations('finance.fiscal.annexes')
  const { storeId, can } = useStore()
  const missing = [ClientPermissions.FINANCE_VIEW, ClientPermissions.FINANCE_EXPORT].find(
    permission => !can(permission)
  )
  const allowed = missing === undefined
  const providers = useFiscalProviders(storeId, allowed)
  const issuer = useFiscalIssuer(storeId, allowed)
  if (missing !== undefined) return <PermissionDenied permission={missing} />
  if (providers.isError && providers.data === undefined) {
    return <LoadFailed error={providers.error} onRetry={() => void providers.refetch()} />
  }
  if (issuer.isError && issuer.data === undefined) {
    return <LoadFailed error={issuer.error} onRetry={() => void issuer.refetch()} />
  }
  if (providers.data === undefined || issuer.data === undefined) return <PageLoading />
  const provider =
    issuer.data === null
      ? undefined
      : providers.data.find(item => item.id === issuer.data?.providerId)
  const annexes = provider?.annexes ?? []
  return (
    <section className="flex max-w-3xl flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </header>
      {issuer.data === null ? (
        <p className="rounded-md border p-3 text-sm" data-testid="annexes-no-issuer">
          {t('noIssuer')}{' '}
          <Link
            href={AppPaths.finance.fiscalIssuer}
            className="text-primary inline-flex items-center underline underline-offset-2 pointer-coarse:min-h-11"
          >
            {t('noIssuerLink')}
          </Link>
        </p>
      ) : annexes.length === 0 ? (
        <p className="text-muted-foreground text-sm" data-testid="annexes-none">
          {t('none')}
        </p>
      ) : (
        <AnnexForm
          // Another store or provider is another list of annexes: the form begins again
          key={`${storeId}:${annexes.map(annex => annex.id).join(',')}`}
          storeId={storeId}
          annexIds={annexes.map(annex => annex.id)}
        />
      )}
    </section>
  )
}

function AnnexForm({ storeId, annexIds }: { storeId: string; annexIds: string[] }): ReactElement {
  const t = useTranslations('finance.fiscal.annexes')
  const ids = useId()
  const clock = useMemo(() => new Date(), [])
  const [draft, setDraft] = useState(() => ({
    annexId: annexIds[0] ?? '',
    ...defaultAnnexMonth(clock)
  }))
  // Read at each render: a tab left open past midnight of the tax zone still offers the new year
  const years = annexYears(new Date())
  const monthNames = useMemo(
    () =>
      ANNEX_MONTHS.map(month =>
        // The name of the month does not depend on the day: the 15th avoids any edge of the zone
        new Intl.DateTimeFormat(undefined, { month: 'long', timeZone: 'UTC' }).format(
          new Date(Date.UTC(2000, month - 1, 15))
        )
      ),
    []
  )
  const take = useFiscalAnnex(storeId)
  const problem = annexProblem(draft, new Date())
  const failure = take.isError ? annexFailureOf(take.error) : null
  const label = (id: string): string =>
    t.has(`names.${id}` as 'noIssuer') ? t(`names.${id}` as 'noIssuer') : id
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={event => {
        event.preventDefault()
        if (problem === null && !take.isPending) {
          take.mutate({ annexId: draft.annexId, year: draft.year, month: draft.month })
        }
      }}
    >
      <p className="text-muted-foreground bg-muted/50 rounded-md border p-3 text-xs">
        {t('caution')}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`${ids}-annex`}>{t('annex')}</Label>
          <select
            id={`${ids}-annex`}
            className={SELECT_CLASS}
            disabled={take.isPending}
            value={draft.annexId}
            onChange={event => {
              if (!take.isPending) take.reset()
              setDraft({ ...draft, annexId: event.target.value })
            }}
          >
            {annexIds.map(id => (
              <option key={id} value={id}>
                {label(id)}
              </option>
            ))}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${ids}-year`}>{t('year')}</Label>
          <select
            id={`${ids}-year`}
            className={SELECT_CLASS}
            disabled={take.isPending}
            value={draft.year}
            onChange={event => {
              if (!take.isPending) take.reset()
              setDraft({ ...draft, year: Number(event.target.value) })
            }}
          >
            {years.map(year => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${ids}-month`}>{t('month')}</Label>
          <select
            id={`${ids}-month`}
            className={SELECT_CLASS}
            disabled={take.isPending}
            value={draft.month}
            onChange={event => {
              if (!take.isPending) take.reset()
              setDraft({ ...draft, month: Number(event.target.value) })
            }}
          >
            {ANNEX_MONTHS.map((month, index) => (
              <option key={month} value={month}>
                {monthNames[index]}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" disabled={problem !== null || take.isPending}>
          <Download aria-hidden className="size-4" />
          {take.isPending ? t('downloading') : t('download')}
        </Button>
      </div>
      {problem === null ? null : (
        <p role="alert" className="text-destructive text-sm" data-testid="annex-problem">
          {t(`problems.${problem}`)}
        </p>
      )}
      {take.isPending ? (
        <p role="status" className="text-muted-foreground text-sm">
          {t('building')}
        </p>
      ) : null}
      {take.isSuccess ? (
        <AnnexSaved fileName={take.data.fileName} notices={take.data.notices} />
      ) : null}
      {failure === null ? null : <AnnexFailed failure={failure} />}
    </form>
  )
}
