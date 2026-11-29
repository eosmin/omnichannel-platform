/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'

import { DsrSellerPage } from './dsr-seller-page'

let mockStore = { storeId: 's1', can: (_permission: string): boolean => true }

jest.mock('../../components/providers/store-context', () => ({ useStore: () => mockStore }))
jest.mock('../../components/finance/dsr-seller-list', () => ({ DsrSellerList: () => null }))
jest.mock('../../components/finance/dsr-seller-index-panel', () => ({
  DsrSellerIndexPanel: ({ storeId }: { storeId: string }) => <p>index-panel:{storeId}</p>
}))
jest.mock('../../lib/api', () => ({ apiClient: { marker: 'client' } }))
jest.mock('../../lib/use-error-text', () => ({ useErrorText: () => () => 'generic-error' }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('../../components/settings/states', () => ({
  PermissionDenied: ({ permission }: { permission?: string }) => <p>denied:{permission}</p>
}))
jest.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values === undefined ? key : `${key}:${JSON.stringify(values)}`,
      { has: () => true }
    )
}))

const tree = (): React.ReactElement => (
  <QueryClientProvider client={new QueryClient()}>
    <DsrSellerPage />
  </QueryClientProvider>
)

describe('the page of the data requests of the sellers', () => {
  it('asks for the permission of the purchases AND the one of the reviewers', () => {
    mockStore = { storeId: 's1', can: permission => permission !== 'customers:dsr_review' }
    render(tree())
    expect(screen.getByText(/^denied:/).textContent).toContain('customers:dsr_review')
    expect(screen.queryByLabelText('documentNumber.label')).toBeNull()
    mockStore = { storeId: 's1', can: permission => permission === 'customers:dsr_review' }
    render(tree())
    expect(screen.getAllByText(/^denied:/).length).toBeGreaterThan(0)
  })

  it('shows an empty form for another store: what was typed for one is not kept for the next', () => {
    mockStore = { storeId: 's1', can: () => true }
    const view = render(tree())
    fireEvent.change(screen.getByLabelText('documentNumber.label'), {
      target: { value: '012345678-9' }
    })
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe(
      '012345678-9'
    )
    expect(screen.getByText('index-panel:s1')).toBeTruthy()
    mockStore = { storeId: 's2', can: () => true }
    view.rerender(tree())
    expect(screen.getByText('index-panel:s2')).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>('documentNumber.label').value).toBe('')
  })
})
