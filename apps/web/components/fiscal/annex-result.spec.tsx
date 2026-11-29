/**
 * @jest-environment jsdom
 */
import { render, screen, within } from '@testing-library/react'

import { AppPaths } from '@platform/api-client'
import { FiscalAnnexRefusals } from '@platform/core/domain'

import {
  type AnnexFailure,
  AnnexFailureKinds,
  AnnexRefusalTargets
} from '../../lib/fiscal/annex-error'

import { AnnexFailed } from './annex-result'

jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values === undefined ? key : `${key}:${JSON.stringify(values)}`
}))

const refused = (
  code: AnnexFailure extends infer F ? (F extends { code: infer C } ? C : never) : never,
  target: (typeof AnnexRefusalTargets)[keyof typeof AnnexRefusalTargets] | null
): AnnexFailure => ({
  kind: AnnexFailureKinds.REFUSED,
  code,
  target,
  count: 2,
  ids: ['p1', 'p2']
})

const EXCLUDED: readonly string[] = [
  FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_UNREADABLE,
  FiscalAnnexRefusals.EXCLUDED_SUBJECT_SELLER_INVALID,
  FiscalAnnexRefusals.EXCLUDED_SUBJECT_DOCUMENT_INVALID,
  FiscalAnnexRefusals.EXCLUDED_SUBJECT_AMOUNTS_INVALID,
  FiscalAnnexRefusals.EXCLUDED_SUBJECT_CLASSIFICATION_INVALID
]

describe.each(Object.values(FiscalAnnexRefusals))('the refusal %s', code => {
  it('says what happened with its count, lists the ids of the purchases and says what to do', () => {
    const excluded = EXCLUDED.includes(code)
    render(
      <AnnexFailed
        failure={refused(
          code,
          excluded ? AnnexRefusalTargets.EXCLUDED_SUBJECT : AnnexRefusalTargets.RECEIPTS
        )}
      />
    )
    const box = screen.getByTestId('annex-refused')
    expect(box.getAttribute('role')).toBe('alert')
    expect(within(box).getByText(`refused.${code}:{"count":2}`)).toBeTruthy()
    expect(
      within(screen.getByTestId('annex-refused-ids'))
        .getAllByRole('listitem')
        .map(item => item.textContent)
    ).toEqual(['p1', 'p2'])
    // The provider names one cause at a time: the person is told that more may follow
    expect(within(box).getByText('refused.oneAtATime')).toBeTruthy()
    expect(
      within(box).getByText(excluded ? 'refused.whatToDoExcludedSubject' : 'refused.whatToDo')
    ).toBeTruthy()
    const link = within(box).getByRole('link')
    expect(link.getAttribute('href')).toBe(
      excluded ? AppPaths.finance.excludedSubjectPurchases : AppPaths.finance.purchases
    )
    expect(link.textContent).toBe(
      excluded ? 'refused.excludedSubjectLink' : 'refused.purchasesLink'
    )
  })
})

describe('a refusal the screen has no words for', () => {
  it('is told in general terms, with no claim about more causes and no place to go', () => {
    render(<AnnexFailed failure={refused(null, null)} />)
    const box = screen.getByTestId('annex-refused')
    expect(within(box).getByText('refused.generic')).toBeTruthy()
    expect(within(box).queryByText('refused.oneAtATime')).toBeNull()
    expect(within(box).queryByText('refused.whatToDo')).toBeNull()
    expect(within(box).queryByRole('link')).toBeNull()
  })
})
