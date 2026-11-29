import { createApiClient } from './api-client'
import {
  createExcludedSubjectPurchase,
  fetchExcludedSubjectPurchasePage,
  voidExcludedSubjectPurchase
} from './excluded-subject-purchases-api'

const KEY = ['test', 'attempt', 'one'].join('-')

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

const purchase = {
  id: 'p1',
  purchasedOn: '2026-11-20',
  seller: { documentType: '13', nameMasked: 'J*** P***', documentMasked: '****5-6' },
  documentSeries: null,
  generationCode: null,
  amountCents: 10000,
  vatWithheldCents: 0,
  incomeTaxWithheldCents: 1000,
  operationType: '1',
  expenseClass: '2',
  sector: '3',
  costType: '4',
  createdAt: '2026-11-20T10:00:00.000Z',
  void: null,
  lines: [{ lineNo: 1, description: 'work', kind: 'service', amountCents: 10000 }]
}

describe('purchases from an excluded subject: api client', () => {
  it('reads a page with the cursor, in the store of the request', async () => {
    const { client, fetchImpl } = setup(
      json(200, { data: [purchase], nextCursor: 'c2', hasMore: true })
    )
    const page = await fetchExcludedSubjectPurchasePage(client, 's1', 'c1')
    expect(page.data[0]?.seller.nameMasked).toBe('J*** P***')
    const [url, init] = fetchImpl.mock.calls[0] ?? ['', {}]
    expect(url).toContain('/excluded-subject-purchases?')
    expect(url).toContain('cursor=c1')
    expect(new Headers(init.headers).get('x-store-id')).toBe('s1')
  })

  it('posts the body as it is, with no field for the income tax', async () => {
    const { client, fetchImpl } = setup(json(201, purchase))
    const body = {
      idempotencyKey: KEY,
      purchasedOn: '2026-11-20',
      seller: { documentType: '13', documentNumber: '123456789', name: 'Juan Perez' },
      vatWithheldCents: 0,
      operationType: '1',
      expenseClass: '2',
      sector: '3',
      costType: '4',
      lines: [{ description: 'work', kind: 'service' as const, amountCents: 10000 }]
    }
    const made = await createExcludedSubjectPurchase(client, 's1', body)
    expect(made.incomeTaxWithheldCents).toBe(1000)
    const [, init] = fetchImpl.mock.calls[0] ?? ['', {}]
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual(body)
  })

  it('voids a record by its id, in the store of the request, with the closed reason and the rectification when one is needed', async () => {
    const voided = {
      ...purchase,
      void: { reason: 'correction', voidedAt: '2026-11-21T10:00:00.000Z' }
    }
    const { client, fetchImpl } = setup(json(200, voided))
    const body = {
      reason: 'correction' as const,
      rectification: { reason: 'data_entry_error' as const }
    }
    const done = await voidExcludedSubjectPurchase(client, 's1', 'p/1', body)
    expect(done.void?.reason).toBe('correction')
    const [url, init] = fetchImpl.mock.calls[0] ?? ['', {}]
    expect(url).toContain('/excluded-subject-purchases/p%2F1/void')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('x-store-id')).toBe('s1')
    expect(JSON.parse(init.body as string)).toEqual(body)
  })
})
