import { FiscalEnvironment, FiscalSubmitOutcome } from '@platform/core/domain'
import type { BuiltDocument, ProviderContext } from '@platform/fiscal/sdk'

import {
  SvCredentialKeys,
  SvEndpoints,
  SvProviderDataKeys,
  SvRejectionReasons,
  SvReturnRefusals
} from './sv-constants'
import type { SvFetch } from './sv-http'
import { svProvider, type SvProvider } from './sv-provider'
import { officialSigner } from './sv-signer'
import { startFakeAuthority, FAKE, verifyJws, type FakeAuthority } from './testing/fake-authority'
import { acceptedDocument, ISSUER } from './testing/sv-fixtures'

// The send of an event of return against the authority of our own (testing/fake-authority.ts). Nothing here reaches the real one.

const ISSUER_OF_FAKE = { ...ISSUER, taxId: '0614-010101-101-1' }
const CREDENTIALS = {
  [SvCredentialKeys.API_PASSWORD]: FAKE.API_PASSWORD,
  [SvCredentialKeys.CERTIFICATE_PASSWORD]: FAKE.KEY_PASSWORD
}
const ctxOf = (over: Partial<ProviderContext> = {}): ProviderContext => ({
  issuer: ISSUER_OF_FAKE,
  credentials: CREDENTIALS,
  idempotencyKey: 'org:return:1',
  attempt: 1,
  ...over
})
const NOW = Date.parse('2026-11-18T15:00:00.000Z')
const EVENT_UUID = '7f1c2a4e-9b3d-4c6a-8e21-5d0f9a7b3c11'
const CODE = EVENT_UUID.toUpperCase()
const PARENT_CODE = String(
  (acceptedDocument().payload['identificacion'] as Record<string, unknown>)['codigoGeneracion']
)

describe('the send of an event of return', () => {
  let authority: FakeAuthority
  let provider: SvProvider
  let clock = NOW

  const make = (over: { endpoints?: typeof SvEndpoints } = {}): SvProvider =>
    svProvider({
      signer: officialSigner({
        baseUrl: authority.baseUrl,
        fetch: (url, init) => fetch(url, init),
        timeoutMs: 2000
      }),
      now: () => clock,
      endpoints: authority.endpoints,
      receptionTimeoutMs: 1000,
      ...over
    })

  const event = (issuedAt = new Date(NOW).toISOString()): Promise<BuiltDocument> =>
    provider.buildReturn({
      documentUuid: EVENT_UUID,
      issuedAt,
      issuer: ISSUER_OF_FAKE,
      original: acceptedDocument(),
      lines: [{ line: 0, quantity: 1, quantityReturnedBefore: 0 }]
    })

  // A provider whose reception of the event does what the spec says; the login and the signer are the ones of the fake
  const answering = (status: number, body: Record<string, string>): SvProvider =>
    reaching(() => Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) }))
  const reaching = (reception: () => ReturnType<SvFetch>): SvProvider =>
    svProvider({
      signer: officialSigner({
        baseUrl: authority.baseUrl,
        fetch: (url, init) => fetch(url, init),
        timeoutMs: 2000
      }),
      now: () => clock,
      endpoints: authority.endpoints,
      fetch: (url, init) =>
        url.endsWith(authority.endpoints[FiscalEnvironment.SANDBOX].returnReception)
          ? reception()
          : fetch(url, init)
    })

  beforeAll(async () => {
    authority = await startFakeAuthority()
  })
  afterAll(async () => {
    await authority.close()
  })
  beforeEach(() => {
    clock = NOW
    authority.forgetDocuments()
    authority.hold(PARENT_CODE, '01')
    authority.signerDown = false
    authority.receptionDown = false
    authority.returnStatus = null
    authority.loginMode = 'normal'
    authority.expireTokens()
    authority.stats.receptions = 0
    authority.stats.signs = 0
    authority.stats.logins = 0
    authority.stats.wrongLogins = 0
    provider = make()
  })

  it('sends the signed event in its envelope and keeps the seal and what was signed', async () => {
    const built = await event()
    const result = await provider.submitReturn(built, ctxOf())
    expect(result.outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
    if (result.outcome !== FiscalSubmitOutcome.ACCEPTED) return
    expect(result.externalNumber).toBe(CODE)
    expect(result.providerData).toMatchObject({
      [SvProviderDataKeys.GENERATION_CODE]: CODE,
      [SvProviderDataKeys.RECEPTION_SEAL]: expect.stringMatching(/^.{40}$/) as unknown,
      [SvProviderDataKeys.ISSUE_DATE]: '2026-11-18',
      [SvProviderDataKeys.PROCESSED_AT]: '17/11/2026 09:00:00'
    })
    const signed = String(result.providerData?.[SvProviderDataKeys.SIGNED_DOCUMENT])
    expect(verifyJws(signed)).toEqual(built.payload)
    expect(authority.stats.lastEnvelope).toMatchObject({
      ambiente: '00',
      version: 1,
      tipoDte: '18',
      codigoGeneracion: CODE,
      idEnvio: expect.any(Number) as unknown
    })
  })

  it('never takes a repeated generation code for an acceptance', async () => {
    const built = await event()
    await provider.submitReturn(built, ctxOf())
    expect(await provider.submitReturn(built, ctxOf({ attempt: 2 }))).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
  })

  it('says the refusal of the authority with its code and its answer', async () => {
    authority.returnStatus = 'refuse'
    const result = await provider.submitReturn(await event(), ctxOf())
    expect(result).toMatchObject({
      outcome: FiscalSubmitOutcome.REJECTED,
      reason: '020',
      response: { estado: 'RECHAZADO' }
    })
    expect(result).not.toHaveProperty('neverSent')
  })

  it.each([400, 404, 405, 415])(
    'says a %p that tells nothing of the event as never taken, with the status',
    async status => {
      authority.returnStatus = status
      expect(await provider.submitReturn(await event(), ctxOf())).toEqual({
        outcome: FiscalSubmitOutcome.REJECTED,
        reason: `${SvReturnRefusals.UNEXPECTED_STATUS}${status}`,
        neverSent: true
      })
    }
  )

  // A 400 that says something of the event is read as what it says, never as an event that was not taken
  it.each<[Record<string, string>, FiscalSubmitOutcome]>([
    [{ estado: 'RECHAZADO' }, FiscalSubmitOutcome.UNAVAILABLE],
    [{ codigoMsg: '096' }, FiscalSubmitOutcome.REJECTED],
    [{ estado: 'RECHAZADO', codigoMsg: '096' }, FiscalSubmitOutcome.REJECTED]
  ])('reads a 400 that says %p', async (body, outcome) => {
    const own = answering(400, body)
    const result = await own.submitReturn(await event(), ctxOf())
    expect(result.outcome).toBe(outcome)
    expect(result).not.toHaveProperty('neverSent')
  })

  // An earlier attempt may have arrived and its answer been lost: nothing a later one meets proves that the event never left
  it.each([400, 404, 405, 415])('waits on a bare %p of a later attempt', async status => {
    authority.returnStatus = status
    expect(await provider.submitReturn(await event(), ctxOf({ attempt: 2 }))).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
  })

  it.each<[string, Partial<ProviderContext>]>([
    ['no credentials', { credentials: {} }],
    [
      'a wrong password of the API',
      { credentials: { ...CREDENTIALS, [SvCredentialKeys.API_PASSWORD]: 'wrong' } }
    ],
    [
      'a wrong password of the certificate',
      { credentials: { ...CREDENTIALS, [SvCredentialKeys.CERTIFICATE_PASSWORD]: 'wrong' } }
    ],
    ['production', { issuer: { ...ISSUER_OF_FAKE, environment: FiscalEnvironment.PRODUCTION } }]
  ])('never says a later attempt never left, with %s', async (_name, over) => {
    expect(await provider.submitReturn(await event(), ctxOf({ ...over, attempt: 2 }))).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
    expect(authority.stats.receptions).toBe(0)
  })

  it.each([408, 429, 500, 502, 503, 504])('waits on a %p: it proves nothing', async status => {
    authority.returnStatus = status
    expect(await provider.submitReturn(await event(), ctxOf())).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
  })

  it('asks for another token when the one it has is not good', async () => {
    await provider.submitReturn(await event(), ctxOf())
    authority.forgetDocuments()
    authority.hold(PARENT_CODE, '01')
    authority.expireTokens()
    const result = await provider.submitReturn(await event(), ctxOf({ attempt: 2 }))
    expect(result.outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
    expect(authority.stats.logins).toBe(2)
  })

  it('sends nothing in production, whose address nobody has confirmed', async () => {
    const issuer = { ...ISSUER_OF_FAKE, environment: FiscalEnvironment.PRODUCTION }
    const built = await event()
    expect(await provider.submitReturn(built, ctxOf({ issuer }))).toEqual({
      outcome: FiscalSubmitOutcome.REJECTED,
      reason: SvReturnRefusals.UNCONFIRMED_ENVIRONMENT,
      neverSent: true
    })
    expect(authority.stats.receptions + authority.stats.signs + authority.stats.logins).toBe(0)
  })

  it('sends nothing without the credentials', async () => {
    expect(await provider.submitReturn(await event(), ctxOf({ credentials: {} }))).toMatchObject({
      reason: SvRejectionReasons.CREDENTIALS_INCOMPLETE,
      neverSent: true
    })
  })

  it('sends nothing that is not an event of return of this environment', async () => {
    const built = await event()
    const other: BuiltDocument = {
      ...built,
      payload: {
        ...built.payload,
        identificacion: { ...(built.payload['identificacion'] as object), ambiente: '01' }
      }
    }
    for (const wrong of [other, { ...built, payload: {} }]) {
      expect(await provider.submitReturn(wrong, ctxOf())).toMatchObject({
        reason: SvRejectionReasons.DOCUMENT_INCOMPLETE,
        neverSent: true
      })
    }
    expect(authority.stats.receptions).toBe(0)
  })

  // The date of the event may be at most five days after the day it is sent, and never in the month after it (Anexo V, field 9)
  it.each([
    ['2026-11-18T15:00:00.000Z', '2026-11-23T15:00:00.000Z', true],
    ['2026-11-18T15:00:00.000Z', '2026-11-24T15:00:00.000Z', false],
    ['2026-11-30T15:00:00.000Z', '2026-12-01T15:00:00.000Z', false]
  ])('sent on %s, an event dated %s goes: %p', async (sentAt, issuedAt, goes) => {
    clock = Date.parse(sentAt)
    const result = await provider.submitReturn(await event(issuedAt), ctxOf())
    expect(result.outcome === FiscalSubmitOutcome.ACCEPTED).toBe(goes)
    if (!goes)
      expect(result).toMatchObject({ reason: SvReturnRefusals.DATE_INVALID, neverSent: true })
  })

  it('sends nothing once the term of the document has passed', async () => {
    const built = await event()
    clock = Date.parse('2027-02-17T15:00:00.000Z')
    expect(await provider.submitReturn(built, ctxOf())).toMatchObject({
      reason: SvReturnRefusals.TERM_PASSED,
      neverSent: true
    })
  })

  // The first attempt may have arrived and its answer been lost: a later one that can no longer be sent says nothing of that
  it('never says a later attempt never left, once the day no longer lets it go', async () => {
    const built = await event()
    clock = Date.parse('2027-02-17T15:00:00.000Z')
    expect(await provider.submitReturn(built, ctxOf({ attempt: 2 }))).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
    expect(authority.stats.receptions).toBe(0)
  })

  it.each([
    ['another event', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', FiscalSubmitOutcome.UNAVAILABLE],
    ['this one in small letters', EVENT_UUID, FiscalSubmitOutcome.ACCEPTED]
  ])('reads a seal answered for %s', async (_name, codigoGeneracion, outcome) => {
    const own = answering(200, {
      estado: 'PROCESADO',
      selloRecibido: 'A'.repeat(40),
      codigoGeneracion
    })
    expect((await own.submitReturn(await event(), ctxOf())).outcome).toBe(outcome)
  })

  it('is refused by the authority when it does not hold the document', async () => {
    authority.forgetDocuments()
    expect(await provider.submitReturn(await event(), ctxOf())).toMatchObject({
      outcome: FiscalSubmitOutcome.REJECTED,
      reason: '057'
    })
  })

  it('waits while the signer or the login is down: nothing says what became of the event', async () => {
    const built = await event()
    authority.signerDown = true
    expect(await provider.submitReturn(built, ctxOf())).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
    authority.signerDown = false
    authority.expireTokens()
    authority.loginMode = 'rateLimited'
    expect(await make().submitReturn(built, ctxOf())).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
    expect(authority.stats.receptions).toBe(0)
  })

  it.each([
    [SvCredentialKeys.API_PASSWORD, SvRejectionReasons.CREDENTIALS_REJECTED],
    [SvCredentialKeys.CERTIFICATE_PASSWORD, SvRejectionReasons.SIGNING_CREDENTIALS_REJECTED]
  ])('sends nothing with a wrong %s', async (key, reason) => {
    const credentials = { ...CREDENTIALS, [key]: 'wrong-password' }
    expect(await provider.submitReturn(await event(), ctxOf({ credentials }))).toEqual({
      outcome: FiscalSubmitOutcome.REJECTED,
      reason,
      neverSent: true
    })
    expect(authority.stats.receptions).toBe(0)
  })

  it('waits when the call gets no answer: the event may have arrived', async () => {
    const own = reaching(() => Promise.reject(new TypeError('network')))
    expect(await own.submitReturn(await event(), ctxOf())).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
  })

  it('waits when the token is refused twice, and says so when the credentials are', async () => {
    const twice = answering(401, {})
    expect(await twice.submitReturn(await event(), ctxOf())).toEqual({
      outcome: FiscalSubmitOutcome.UNAVAILABLE
    })
    const credentials = answering(400, { estado: 'RECHAZADO', codigoMsg: '100' })
    expect(await credentials.submitReturn(await event(), ctxOf())).toMatchObject({
      reason: SvRejectionReasons.CREDENTIALS_REJECTED,
      neverSent: true
    })
  })

  it('sends on the last day of the term of the document', async () => {
    clock = Date.parse('2027-02-16T15:00:00.000Z')
    const built = await event(new Date(clock).toISOString())
    expect((await provider.submitReturn(built, ctxOf())).outcome).toBe(FiscalSubmitOutcome.ACCEPTED)
  })

  it('holds the address of the event in one place, the one of the reception of documents until it is confirmed', () => {
    for (const environment of Object.values(FiscalEnvironment)) {
      expect(SvEndpoints[environment].returnReception).toBe('/fesv/recepciondte')
    }
  })
})
