/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'

import { ApiError, QueryKeys } from '@platform/api-client'

import {
  useCreateDsrSellerRequest,
  useDsrSellerDecision,
  useDsrSellerExportDownload,
  useSettleDsrSellerIndexMark
} from './use-dsr-seller'

const mockCreate = jest.fn<Promise<unknown>, unknown[]>()
const mockApprove = jest.fn<Promise<unknown>, unknown[]>()
const mockDownload = jest.fn<Promise<unknown>, unknown[]>()
const mockSettle = jest.fn<Promise<unknown>, unknown[]>()

jest.mock('@platform/api-client', () => ({
  ...jest.requireActual<object>('@platform/api-client'),
  createDsrSellerRequest: (...args: unknown[]): unknown => mockCreate(...args),
  approveDsrSellerRequest: (...args: unknown[]): unknown => mockApprove(...args),
  downloadDsrSellerExport: (...args: unknown[]): unknown => mockDownload(...args),
  settleDsrSellerIndexMark: (...args: unknown[]): unknown => mockSettle(...args)
}))
jest.mock('../api', () => ({ apiClient: { marker: 'client' } }))

const denied = (): ApiError => new ApiError(403, 'PERMISSION_DENIED', 'x', null, {})
const LIST = QueryKeys.purchases.dsrSeller('s1')
const SESSION = QueryKeys.session

let client: QueryClient
let invalidated: unknown[]
function wrapper({ children }: { children: ReactNode }): ReactElement {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
beforeEach(() => {
  jest.clearAllMocks()
  client = new QueryClient()
  invalidated = []
  jest.spyOn(client, 'invalidateQueries').mockImplementation(filters => {
    invalidated.push(filters?.queryKey)
    return Promise.resolve()
  })
})
const readSession = (): boolean =>
  invalidated.some(key => JSON.stringify(key) === JSON.stringify(SESSION))
const readList = (): boolean =>
  invalidated.some(key => JSON.stringify(key) === JSON.stringify(LIST))

const asked = { requestId: 'r1', signal: new AbortController().signal }

describe('a refusal for lack of permission reads the permissions of the person again, in every action of the screen', () => {
  it.each([
    ['opening a request', () => useCreateDsrSellerRequest('s1'), mockCreate, {}],
    [
      'deciding',
      () => useDsrSellerDecision('s1'),
      mockApprove,
      { kind: 'approve', id: 'r1', body: {} }
    ],
    ['downloading the file', () => useDsrSellerExportDownload('s1'), mockDownload, asked],
    [
      'settling an unreadable seller',
      () => useSettleDsrSellerIndexMark('s1'),
      mockSettle,
      { purchaseId: 'p1', body: {} }
    ]
  ] as const)('after %s', async (_name, hook, api, variables) => {
    api.mockRejectedValue(denied())
    const { result } = renderHook(
      () => hook() as never as { mutateAsync: (v: unknown) => Promise<unknown> },
      { wrapper }
    )
    await act(async () => {
      await result.current.mutateAsync(variables).catch(() => undefined)
    })
    expect(readSession()).toBe(true)
  })

  it('and not after another refusal', async () => {
    mockDownload.mockRejectedValue(new ApiError(409, 'RESOURCE_CONFLICT', 'x', null, {}))
    const { result } = renderHook(() => useDsrSellerExportDownload('s1'), { wrapper })
    await act(async () => {
      await result.current.mutateAsync(asked).catch(() => undefined)
    })
    expect(readSession()).toBe(false)
  })
})

describe('the file that is gone while the list said it stood', () => {
  it('reads the list again after a download that says the file is not ready', async () => {
    mockDownload.mockRejectedValue(new ApiError(409, 'DSR_SELLER_EXPORT_NOT_READY', 'x', null, {}))
    const { result } = renderHook(() => useDsrSellerExportDownload('s1'), { wrapper })
    await act(async () => {
      await result.current.mutateAsync(asked).catch(() => undefined)
    })
    expect(readList()).toBe(true)
  })

  it('does not for another refusal', async () => {
    mockDownload.mockRejectedValue(new ApiError(409, 'RESOURCE_CONFLICT', 'x', null, {}))
    const { result } = renderHook(() => useDsrSellerExportDownload('s1'), { wrapper })
    await act(async () => {
      await result.current.mutateAsync(asked).catch(() => undefined)
    })
    expect(readList()).toBe(false)
  })
})
