import { TenantHeaders } from '@platform/core/auth'

import { createApiClient } from './api-client'
import { downloadDsrSellerExport } from './dsr-seller-api'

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

const answer = {
  url: 'https://bucket.example.com/file.zip',
  filename: 'export.zip',
  expiresInSeconds: 300,
  fileExpiresAt: '2027-03-01T00:00:00.000Z',
  password: 'secret'
}

describe('the file of a seller request', () => {
  it('asks with a POST, no body, and reads the link and the password of the one answer', async () => {
    const { client, fetchImpl } = setup(json(200, answer))

    const view = await downloadDsrSellerExport(client, 's1', 'r 1')

    const [url, init] = fetchImpl.mock.calls[0] ?? ['', {}]
    expect(url).toBe('https://api.example.com/api/v1/compliance/dsr-seller/r%201/export-download')
    expect(init.method).toBe('POST')
    expect(init.body).toBeUndefined()
    // The store of the page decides which organization answers: the header must carry it
    expect(new Headers(init.headers).get(TenantHeaders.STORE_ID)).toBe('s1')
    expect(view).toEqual(answer)
  })

  it('hands the signal of the caller to the request, so that leaving cancels it', async () => {
    const { client, fetchImpl } = setup(json(200, answer))
    const controller = new AbortController()

    await downloadDsrSellerExport(client, 's1', 'r1', controller.signal)

    expect(fetchImpl.mock.calls[0]?.[1].signal).toBe(controller.signal)
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd'])(
    'refuses a link that is not http(s): %s',
    async url => {
      const { client } = setup(json(200, { ...answer, url }))
      await expect(downloadDsrSellerExport(client, 's1', 'r1')).rejects.toThrow()
    }
  )

  it.each([{ fileExpiresAt: 'soon' }, { expiresInSeconds: 0 }])(
    'refuses an answer the dialog could not draw: %j',
    async bad => {
      const { client } = setup(json(200, { ...answer, ...bad }))
      await expect(downloadDsrSellerExport(client, 's1', 'r1')).rejects.toThrow()
    }
  )

  it('refuses an answer without a password', async () => {
    const { client } = setup(json(200, { ...answer, password: '' }))
    await expect(downloadDsrSellerExport(client, 's1', 'r1')).rejects.toThrow()
  })
})
