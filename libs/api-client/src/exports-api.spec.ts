import { TenantHeaders } from '@platform/core/auth'

import { createApiClient } from './api-client'
import { fetchExportDownload, fetchExports, requestCustomersExport } from './exports-api'

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function setup(response: Response) {
  const fetchImpl = jest
    .fn<Promise<Response>, [string, RequestInit]>()
    .mockImplementation(() => Promise.resolve(response.clone()))
  const client = createApiClient({
    baseUrl: 'https://api.example.com',
    getAccessToken: () => 'token',
    refreshAccessToken: () => Promise.resolve('token'),
    fetchImpl: fetchImpl as unknown as typeof fetch
  })
  return { client, fetchImpl }
}

const row = {
  id: 'e1',
  type: 'media_zip',
  format: 'zip',
  status: 'ready',
  filename: 'files.zip',
  rowCount: 3,
  progress: null,
  error: null,
  createdAt: '2026-11-01T10:00:00.000Z',
  completedAt: '2026-11-01T10:01:00.000Z',
  expiresAt: '2026-11-08T10:01:00.000Z'
}

const none = { type: null, status: null }

describe('fetchExports', () => {
  it('asks the list in the store of the request, with the cursor when there is one', async () => {
    const { client, fetchImpl } = setup(json(200, { data: [row], nextCursor: 'c2', hasMore: true }))
    const page = await fetchExports(client, 'store-1', none, 'c1')
    expect(page.data[0]?.id).toBe('e1')
    expect(page.nextCursor).toBe('c2')
    const [url, init] = fetchImpl.mock.calls[0] ?? []
    expect(url).toBe('https://api.example.com/api/v1/exports?cursor=c1')
    expect(new Headers(init?.headers).get(TenantHeaders.STORE_ID)).toBe('store-1')
  })

  it('reads the format of a CSV and the version it was written in, and takes a row without them for none', async () => {
    const { client } = setup(
      json(200, {
        data: [
          { ...row, id: 'e3', formatId: 'export_orders', formatVersion: 2 },
          { ...row, id: 'e4', formatId: 7, formatVersion: 'x' },
          row
        ],
        nextCursor: null,
        hasMore: false
      })
    )
    const page = await fetchExports(client, 'store-1', none, null)
    expect(page.data.map(item => [item.formatId, item.formatVersion])).toEqual([
      ['export_orders', 2],
      [null, null],
      [null, null]
    ])
  })

  it('sends the kind and the state the member narrowed to', async () => {
    const { client, fetchImpl } = setup(json(200, { data: [], nextCursor: null, hasMore: false }))
    await fetchExports(client, 'store-1', { type: 'media_zip', status: 'pending' }, null)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.example.com/api/v1/exports?type=media_zip&status=pending'
    )
  })

  it('reads the progress of a file being prepared, and takes a bad one for none', async () => {
    const { client } = setup(
      json(200, {
        data: [
          { ...row, status: 'pending', progress: 40 },
          { ...row, id: 'e2', progress: 'x' }
        ],
        nextCursor: null,
        hasMore: false
      })
    )
    const page = await fetchExports(client, 'store-1', none, null)
    expect(page.data.map(item => item.progress)).toEqual([40, null])
  })

  it('asks the first page with no query, and keeps a kind or state it does not know', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        data: [{ ...row, type: 'invoices', status: 'paused' }],
        nextCursor: null,
        hasMore: false
      })
    )
    const page = await fetchExports(client, 'store-1', none, null)
    expect(page.data[0]?.type).toBe('invoices')
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.example.com/api/v1/exports')
  })
})

describe('fetchExportDownload', () => {
  it('asks the signed link of one export', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        url: 'https://files.example.com/x',
        filename: 'files.zip',
        expiresInSeconds: 300
      })
    )
    const link = await fetchExportDownload(client, 'store-1', 'e1')
    expect(link.url).toBe('https://files.example.com/x')
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.example.com/api/v1/exports/e1/download')
  })
})

describe('requestCustomersExport', () => {
  it('asks for the file of the search the page shows, encoded, and trims it', async () => {
    const { client, fetchImpl } = setup(json(202, row))
    await requestCustomersExport(client, 'store-1', '  ana & co ')
    const [url, init] = fetchImpl.mock.calls[0] ?? []
    expect(url).toBe('https://api.example.com/api/v1/customers/export?q=ana+%26+co')
    expect(new Headers(init?.headers).get(TenantHeaders.STORE_ID)).toBe('store-1')
  })

  it('asks with no query when nothing is searched', async () => {
    const { client, fetchImpl } = setup(json(202, row))
    await requestCustomersExport(client, 'store-1', '   ')
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.example.com/api/v1/customers/export')
  })
})
