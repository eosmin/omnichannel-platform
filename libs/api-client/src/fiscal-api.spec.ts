import {
  FiscalDeliverySubject,
  FiscalDocumentStatus,
  FiscalEvidenceKind,
  FiscalHandMeans,
  FiscalVoidKind
} from '@platform/core/domain'

import { createApiClient } from './api-client'
import {
  confirmFiscalIssuerChange,
  fetchFiscalAnnex,
  fetchFiscalDelivery,
  fetchFiscalDocument,
  fetchFiscalDocumentPage,
  fetchFiscalEvidenceUrls,
  fetchFiscalIssuer,
  fetchFiscalProviders,
  fetchFiscalSeries,
  handOverFiscalDelivery,
  patchFiscalReceiver,
  putFiscalIssuer,
  replaceFiscalDocument,
  retryFiscalDocument,
  voidFiscalDocument
} from './fiscal-api'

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

const callOf = (fetchImpl: jest.Mock<Promise<Response>, [string, RequestInit]>) => {
  const [url, init] = fetchImpl.mock.calls[0] ?? ['', {}]
  return { url, init, headers: new Headers(init.headers) }
}

const detail = {
  orderNumber: 'ORD-1',
  pricesIncludeTax: true,
  lines: [
    {
      description: 'Widget',
      quantity: 1,
      unitPriceCents: 1130,
      taxRateBps: 1300,
      taxCents: 130,
      totalCents: 1130
    }
  ],
  shippingCents: 0,
  shippingTaxCents: 0,
  discountCents: 0,
  taxBreakdown: [{ taxRateBps: 1300, baseCents: 1000, taxCents: 130 }],
  consistent: true,
  issuer: {
    legalName: 'Shop',
    taxId: 'T-1',
    registrationId: null,
    address: { line1: 'Street 1' },
    activityCode: null,
    establishmentCode: null,
    environment: 'sandbox'
  }
}

const document = {
  id: 'd1',
  storeId: 's1',
  orderId: 'o1',
  purchaseId: null,
  kind: 'sale',
  shipmentId: null,
  returnId: null,
  parentDocumentId: null,
  replacesDocumentId: null,
  replacedByDocumentId: null,
  journalEntryId: null,
  sequenceNumber: 12,
  documentType: 'pending',
  status: 'accepted',
  providerId: 'p',
  environment: 'sandbox',
  externalNumber: 'X-1',
  currency: 'USD',
  totalCents: 11300,
  taxCents: 1300,
  rejectionReason: null,
  attempts: 1,
  stuck: false,
  allowedActions: {
    editReceiver: false,
    retry: false,
    void: true,
    replace: false,
    confirmIssuerChange: false
  },
  voidReason: null,
  voidedAt: null,
  issuedAt: '2026-02-03T10:00:00.000Z',
  createdAt: '2026-02-03T09:00:00.000Z',
  receiver: { name: 'Ana', taxIdMasked: '****1234', complete: true }
}

const attention = { rejected: 2, stuck: 1 }

describe('the fiscal documents', () => {
  it('reads a page with only the filters that are set, for the store of the header', async () => {
    const { client, fetchImpl } = setup(
      json(200, { data: [document], nextCursor: '12', hasMore: true, attention })
    )
    const page = await fetchFiscalDocumentPage(
      client,
      'store-1',
      { status: FiscalDocumentStatus.REJECTED },
      '40'
    )
    const { url, headers } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents?')
    expect(url).toContain('status=rejected')
    expect(url).toContain('cursor=40')
    expect(url).not.toContain('orderId')
    expect(headers.get('X-Store-Id')).toBe('store-1')
    expect(page.data[0]?.sequenceNumber).toBe(12)
    expect(page.nextCursor).toBe('12')
    // What the server decides is carried as it came: the buttons, the stuck flag, the replacement and the counts of the whole organization
    expect(page.data[0]).toMatchObject({ stuck: false, replacedByDocumentId: null })
    expect(page.data[0]?.allowedActions.void).toBe(true)
    expect(page.attention).toEqual({ rejected: 2, stuck: 1 })
  })

  it('asks with no query at all when nothing narrows the list', async () => {
    const { client, fetchImpl } = setup(
      json(200, { data: [], nextCursor: null, hasMore: false, attention })
    )
    await fetchFiscalDocumentPage(client, 's', {}, null)
    expect(callOf(fetchImpl).url.endsWith('/fiscal/documents')).toBe(true)
  })

  it('refuses a document with a status the lifecycle does not have', async () => {
    const { client } = setup(
      json(200, {
        data: [{ ...document, status: 'invented' }],
        nextCursor: null,
        hasMore: false,
        attention
      })
    )
    await expect(fetchFiscalDocumentPage(client, 's', {}, null)).rejects.toThrow()
  })

  it('reads one document from its envelope', async () => {
    const { client, fetchImpl } = setup(json(200, { data: { ...document, detail } }))
    const read = await fetchFiscalDocument(client, 's', 'd1')
    expect(read.receiver.taxIdMasked).toBe('****1234')
    expect(read.detail.lines[0]?.description).toBe('Widget')
    expect(callOf(fetchImpl).url).toContain('/fiscal/documents/d1')
  })

  it('refuses a detail with no sealed snapshot, and sends the period of the list', async () => {
    const bad = setup(json(200, { data: document }))
    await expect(fetchFiscalDocument(bad.client, 's', 'd1')).rejects.toThrow()
    const page = setup(json(200, { data: [], nextCursor: null, hasMore: false, attention }))
    await fetchFiscalDocumentPage(
      page.client,
      's',
      { from: '2026-01-01T00:00:00.000Z', to: '' },
      null
    )
    const { url } = callOf(page.fetchImpl)
    expect(url).toContain('from=2026-01-01T00%3A00%3A00.000Z')
    expect(url).not.toContain('to=')
  })

  it('fixes a receiver with the body as given, and never reads a full tax id back', async () => {
    const { client, fetchImpl } = setup(json(200, { data: document }))
    await patchFiscalReceiver(client, 's', 'd1', { name: 'Ana', address: { line: 'Street 1' } })
    const { url, init } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents/d1/receiver')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ name: 'Ana', address: { line: 'Street 1' } })
  })

  it('sends again, voids with its reason and makes the document again', async () => {
    const retried = setup(json(200, { data: { queued: true } }))
    await retryFiscalDocument(retried.client, 's', 'd1')
    expect(callOf(retried.fetchImpl).url).toContain('/fiscal/documents/d1/retry')
    expect(callOf(retried.fetchImpl).init.method).toBe('POST')

    const voided = setup(json(200, { data: { ...document, status: 'voided' } }))
    const view = await voidFiscalDocument(voided.client, 's', 'd1', { reason: 'wrong receiver' })
    expect(view.status).toBe('voided')
    expect(JSON.parse(callOf(voided.fetchImpl).init.body as string)).toEqual({
      reason: 'wrong receiver'
    })

    // The people and the kind a provider asks for travel with the reason
    const party = { name: 'Ana', idType: '13', idNumber: '1' }
    const detailed = setup(json(200, { data: { ...document, status: 'voided' } }))
    await voidFiscalDocument(detailed.client, 's', 'd1', {
      reason: 'wrong receiver',
      kind: FiscalVoidKind.RESCISSION,
      responsible: party,
      requester: party
    })
    expect(JSON.parse(callOf(detailed.fetchImpl).init.body as string)).toEqual({
      reason: 'wrong receiver',
      kind: 'rescission',
      responsible: party,
      requester: party
    })

    const replaced = setup(json(200, { data: { ...document, id: 'd2' } }))
    expect((await replaceFiscalDocument(replaced.client, 's', 'd1')).id).toBe('d2')
    expect(callOf(replaced.fetchImpl).url).toContain('/fiscal/documents/d1/replace')
  })

  it('refuses an answer to a retry that did not queue the document', async () => {
    const { client } = setup(json(200, { data: { queued: false } }))
    await expect(retryFiscalDocument(client, 's', 'd1')).rejects.toThrow()
  })
})

describe('the fiscal issuer', () => {
  const issuer = {
    providerId: 'p',
    legalName: 'Shop',
    taxId: '123',
    registrationId: null,
    address: { line: 'Street 1' },
    activityCode: null,
    establishmentCode: null,
    establishmentType: null,
    pointOfSaleCode: null,
    phone: null,
    email: null,
    environment: 'sandbox',
    issueOn: 'delivered',
    nextSequence: 5,
    credentialsSet: true,
    updatedAt: '2026-02-03T10:00:00.000Z'
  }

  it('is null while none is set up', async () => {
    const { client } = setup(json(200, { data: null }))
    expect(await fetchFiscalIssuer(client, 's')).toBeNull()
  })

  it('reads whether credentials are set and never their values', async () => {
    const { client } = setup(json(200, { data: issuer }))
    const view = await fetchFiscalIssuer(client, 's')
    expect(view?.credentialsSet).toBe(true)
    expect(view).not.toHaveProperty('credentials')
  })

  it('writes the issuer with PUT and the body as given', async () => {
    const { client, fetchImpl } = setup(json(200, { data: issuer }))
    await putFiscalIssuer(client, 's', {
      providerId: 'p',
      legalName: 'Shop',
      taxId: '123',
      registrationId: null,
      address: { line: 'Street 1' },
      activityCode: null,
      establishmentCode: null,
      environment: 'sandbox' as never,
      issueOn: 'delivered' as never,
      credentials: { key: 'secret' }
    })
    const { url, init } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/issuer')
    expect(init.method).toBe('PUT')
    expect((JSON.parse(init.body as string) as { credentials: unknown }).credentials).toEqual({
      key: 'secret'
    })
  })

  it('reads the providers of the deployment with their manifests', async () => {
    const { client } = setup(
      json(200, {
        data: [
          {
            id: 'p',
            countryCode: 'XX',
            manifest: {
              documentTypes: [{ id: 't', label: 'Type', requiredReceiverFields: ['name'] }],
              requiredIssuerFields: ['legalName'],
              credentialKeys: ['signingKey'],
              environments: ['sandbox'],
              catalogs: { activities: [{ code: '1', label: 'One' }] },
              issuerFieldCatalogs: { activityCode: 'activities' },
              purchaseFieldCatalogs: { sector: 'activities' },
              voidInputs: {
                identityCatalog: 'ids',
                kinds: ['correction', 'rescission'],
                requiresParties: true,
                kindsWithReplacement: ['correction'],
                reasonMaxLength: 200
              }
            },
            contingency: null,
            annexes: [{ id: 'a-sales', purchases: false }]
          }
        ]
      })
    )
    const providers = await fetchFiscalProviders(client, 's')
    expect(providers[0]?.annexes).toEqual([{ id: 'a-sales', purchases: false }])
    expect(providers[0]?.manifest.credentialKeys).toEqual(['signingKey'])
    // What an invalidation asks of the person is read as the provider declares it
    expect(providers[0]?.manifest.catalogs).toEqual({ activities: [{ code: '1', label: 'One' }] })
    expect(providers[0]?.manifest.issuerFieldCatalogs).toEqual({ activityCode: 'activities' })
    expect(providers[0]?.manifest.purchaseFieldCatalogs).toEqual({ sector: 'activities' })
    expect(providers[0]?.manifest.voidInputs).toEqual({
      identityCatalog: 'ids',
      kinds: ['correction', 'rescission'],
      requiresParties: true,
      kindsWithReplacement: ['correction'],
      reasonMaxLength: 200
    })
  })
})

describe('the series of correlatives', () => {
  it('reads what each counts and the number the next document takes, through the store', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        data: [
          {
            scope: { providerId: 'p', environment: 'sandbox', documentType: '01' },
            nextNumber: 5,
            updatedAt: '2026-11-17T00:00:00.000Z'
          }
        ]
      })
    )
    const series = await fetchFiscalSeries(client, 's')
    expect(series[0]).toMatchObject({ nextNumber: 5, scope: { documentType: '01' } })
    expect(callOf(fetchImpl).url).toContain('/fiscal/series')
  })

  it('refuses an answer that is not a list of series', async () => {
    const { client } = setup(json(200, { data: [{ scope: { a: 1 }, nextNumber: 'x' }] }))
    await expect(fetchFiscalSeries(client, 's')).rejects.toBeDefined()
  })
})

describe('the evidence of a document', () => {
  it('asks the signed link of one kind, for the document named, through the store', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        data: {
          url: 'https://files.example.com/e?sig=1',
          filename: 'response.json',
          contentType: 'application/json',
          variants: { full: null, medium: null, thumb: null }
        }
      })
    )
    const urls = await fetchFiscalEvidenceUrls(
      client,
      's1',
      'd 1',
      FiscalEvidenceKind.VOID_RESPONSE
    )
    expect(urls.url).toContain('sig=1')
    const { url, init, headers } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents/d%201/evidence/void_response')
    expect(init.method === undefined || init.method === 'GET').toBe(true)
    expect(headers.get('x-store-id')).toBe('s1')
  })

  it('refuses a link that is not an http(s) url', async () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x']) {
      const { client } = setup(
        json(200, {
          data: {
            url,
            filename: 'a',
            contentType: 'application/json',
            variants: { full: null, medium: null, thumb: null }
          }
        })
      )
      await expect(
        fetchFiscalEvidenceUrls(client, 's1', 'd1', FiscalEvidenceKind.DOCUMENT)
      ).rejects.toThrow()
    }
  })

  it('refuses a link that is not a url', async () => {
    const { client } = setup(
      json(200, {
        data: {
          url: 'not a url',
          filename: 'a',
          contentType: 'application/json',
          variants: { full: null, medium: null, thumb: null }
        }
      })
    )
    await expect(
      fetchFiscalEvidenceUrls(client, 's1', 'd1', FiscalEvidenceKind.DOCUMENT)
    ).rejects.toBeDefined()
  })
})

describe('confirmFiscalIssuerChange', () => {
  it('posts the reason to the document and reads that it was queued', async () => {
    const { client, fetchImpl } = setup(json(200, { data: { queued: true } }))
    await expect(
      confirmFiscalIssuerChange(client, 's1', 'd1', 'not at the old authority')
    ).resolves.toBeUndefined()
    const { url, init } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents/d1/confirm-issuer-change')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ reason: 'not at the old authority' })
  })
})

describe('the refusals of the evidence and of the issuer change', () => {
  const refusal = (status: number, code: string, reason?: string): Response =>
    json(status, {
      error: {
        code,
        message: 'refused',
        ...(reason === undefined ? {} : { metadata: { reason } })
      },
      correlationId: 'c1'
    })

  it('keeps the status of a file that is not there', async () => {
    const { client } = setup(refusal(404, 'RESOURCE_NOT_FOUND'))
    await expect(
      fetchFiscalEvidenceUrls(client, 's1', 'd1', FiscalEvidenceKind.RESPONSE)
    ).rejects.toMatchObject({ status: 404 })
  })

  it('keeps the reason of a refused confirmation, for the screen to tell them apart', async () => {
    const { client } = setup(refusal(409, 'FISCAL_DOCUMENT_INVALID_TRANSITION', 'no_issuer_change'))
    await expect(confirmFiscalIssuerChange(client, 's1', 'd1', 'checked')).rejects.toMatchObject({
      status: 409,
      metadata: { reason: 'no_issuer_change' }
    })
  })

  it('does not take an answer that says it was not queued', async () => {
    const { client } = setup(json(200, { data: { queued: false } }))
    await expect(confirmFiscalIssuerChange(client, 's1', 'd1', 'checked')).rejects.toThrow()
  })
})

describe('the delivery of the files of a document', () => {
  const delivery = {
    documentId: 'd1',
    subject: 'document',
    state: 'not_sent',
    route: 'none',
    reason: 'no_channel',
    means: null,
    handedOverAt: null,
    files: ['representation', 'dte_file']
  }

  it('reads how the files reached the receiver and which of them exist, through the store', async () => {
    const { client, fetchImpl } = setup(json(200, { data: delivery }))
    const view = await fetchFiscalDelivery(client, 's1', 'd 1')
    expect(view.files).toEqual(['representation', 'dte_file'])
    const { url, headers } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents/d%201/delivery?subject=document')
    expect(headers.get('x-store-id')).toBe('s1')
  })

  it('reads the delivery of the invalidation under its own subject', async () => {
    const { client, fetchImpl } = setup(
      json(200, { data: { ...delivery, subject: 'void', files: ['void_response'] } })
    )
    const view = await fetchFiscalDelivery(
      client,
      's1',
      'd1',
      undefined,
      FiscalDeliverySubject.VOID
    )
    expect(view).toMatchObject({ subject: 'void', files: ['void_response'] })
    expect(callOf(fetchImpl).url).toContain('/fiscal/documents/d1/delivery?subject=void')
  })

  it('records the hand delivery with the means and nothing else', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        data: {
          ...delivery,
          state: 'sent',
          route: 'manual',
          means: 'paper',
          handedOverAt: '2026-11-27T10:00:00.000Z'
        }
      })
    )
    const view = await handOverFiscalDelivery(client, 's1', 'd1', { means: FiscalHandMeans.PAPER })
    expect(view.route).toBe('manual')
    const { url, init } = callOf(fetchImpl)
    expect(url).toContain('/fiscal/documents/d1/delivery')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ means: 'paper' })
  })

  it('records the hand delivery of an invalidation with its subject and the answer of the authority', async () => {
    const { client, fetchImpl } = setup(
      json(200, {
        data: { ...delivery, subject: 'void', state: 'sent', route: 'manual', means: 'answer' }
      })
    )
    const view = await handOverFiscalDelivery(client, 's1', 'd1', {
      means: FiscalHandMeans.ANSWER,
      subject: FiscalDeliverySubject.VOID
    })
    expect(view).toMatchObject({ subject: 'void', means: 'answer' })
    expect(JSON.parse(callOf(fetchImpl).init.body as string)).toEqual({
      means: 'answer',
      subject: 'void'
    })
  })

  it('refuses an answer with a route or a file kind it does not know', async () => {
    const { client } = setup(json(200, { data: { ...delivery, route: 'carrier-pigeon' } }))
    await expect(fetchFiscalDelivery(client, 's1', 'd1')).rejects.toBeDefined()
  })
})

describe('the annexes of the monthly return', () => {
  it('asks for one by id, year and month and hands the bytes back as they came, with the notices header', async () => {
    const bytes = new Uint8Array([0x31, 0x3b, 0x32, 0x0d, 0x0a, 0xc3, 0xa9])
    const { client, fetchImpl } = setup(
      new Response(bytes, { status: 200, headers: { 'x-annex-notices': 'left_out=1,re_export=1' } })
    )
    const file = await fetchFiscalAnnex(client, 's1', { annexId: 'a-sales', year: 2026, month: 11 })
    expect([...new Uint8Array(file.bytes)]).toEqual([...bytes])
    expect(file.notices).toBe('left_out=1,re_export=1')
    const call = callOf(fetchImpl)
    expect(call.url).toBe(
      'https://api.example.com/api/v1/fiscal/annexes/a-sales?year=2026&month=11'
    )
    expect(call.headers.get('x-store-id')).toBe('s1')
  })

  it('has no notices when the header is missing, and reads the refusal of a month as the api error', async () => {
    const { client } = setup(new Response(new Uint8Array([0x41]), { status: 200 }))
    expect(
      (await fetchFiscalAnnex(client, 's1', { annexId: 'a', year: 2026, month: 1 })).notices
    ).toBeNull()
    const refused = setup(
      json(409, {
        error: {
          code: 'conflict',
          message: 'x',
          metadata: { reason: 'annex_refused', code: 'c', count: 3, ids: ['r1'] }
        },
        correlationId: 'c-1'
      })
    )
    await expect(
      fetchFiscalAnnex(refused.client, 's1', { annexId: 'a', year: 2026, month: 1 })
    ).rejects.toMatchObject({ status: 409, metadata: { count: 3, ids: ['r1'] } })
  })
})
