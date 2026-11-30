/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react'

import type { FiscalDocumentView } from '@platform/api-client'
import { FiscalDocumentKind } from '@platform/core/domain'

import { ReceiverDialog } from './receiver-dialog'

jest.mock('../../lib/fiscal/use-fiscal', () => ({
  usePatchFiscalReceiver: () => ({ isPending: false, mutate: jest.fn() })
}))
jest.mock('../../lib/fiscal/use-fiscal-error-text', () => ({
  useFiscalErrorText: () => () => 'generic-error'
}))
jest.mock('../providers/store-context', () => ({ useStore: () => ({ storeId: 's1' }) }))
jest.mock('../../lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key
}))

const documentOf = (kind: FiscalDocumentKind): FiscalDocumentView =>
  ({
    id: 'd1',
    kind,
    sequenceNumber: 7,
    documentType: 'x',
    receiver: { name: null, taxIdMasked: null }
  }) as unknown as FiscalDocumentView

const open = (kind: FiscalDocumentKind): void => {
  render(
    <ReceiverDialog
      document={documentOf(kind)}
      provider={undefined}
      open
      onOpenChange={jest.fn()}
    />
  )
}

describe('ReceiverDialog', () => {
  it('asks for the name and the number of the receiver of a sale document', () => {
    open(FiscalDocumentKind.SALE)
    expect(screen.getByLabelText('fields.name')).toBeTruthy()
    expect(screen.getByLabelText('fields.taxId')).toBeTruthy()
    expect(screen.queryByText('sellerFixedHint')).toBeNull()
  })

  it('does not offer the name and the number of the seller of a purchase document', () => {
    open(FiscalDocumentKind.PURCHASE)
    expect(screen.queryByLabelText('fields.name')).toBeNull()
    expect(screen.queryByLabelText('fields.taxId')).toBeNull()
    expect(screen.getByText('sellerFixedHint')).toBeTruthy()
    expect(screen.getByLabelText('fields.email')).toBeTruthy()
    expect(screen.getByLabelText('fields.phone')).toBeTruthy()
  })
})
