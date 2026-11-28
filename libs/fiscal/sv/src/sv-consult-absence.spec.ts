import { FiscalConsultState, FiscalEnvironment } from '@platform/core/domain'
import type { BuiltDocument, ProviderContext } from '@platform/fiscal/sdk'

import { SvCredentialKeys } from './sv-constants'
import { SvTransportError, type SvFetch } from './sv-http'
import { SvNotFoundCodes } from './sv-responses'
import { consultDocument, type SvTransmissionDeps } from './sv-transmission'
import { ISSUER } from './testing/sv-fixtures'

// What the consultation of one document by its generation code tells about the ABSENCE of the document. Giving a lot up refuses the documents
// the authority does not hold, so "I do not know" must never read as "it is not there": only the authority saying so does (a code of
// `notFoundCodes`, empty until the sandbox says which they are).

const CONTEXT: ProviderContext = {
  issuer: { ...ISSUER, environment: FiscalEnvironment.SANDBOX },
  credentials: {
    [SvCredentialKeys.API_PASSWORD]: 'api-password',
    [SvCredentialKeys.CERTIFICATE_PASSWORD]: 'key-password'
  },
  idempotencyKey: 'org:doc:1',
  attempt: 1
}
const BUILT: BuiltDocument = {
  documentType: '01',
  missingReceiverFields: [],
  payload: {
    identificacion: {
      codigoGeneracion: '6C1A4B35-1D1E-4E5A-9F0B-3A1C2D4E5F60',
      numeroControl: 'DTE-01-M001P001-000000000000001',
      tipoDte: '01',
      fecEmi: '2026-11-27',
      version: 1
    }
  }
}

function depsOf(
  answer: { status: number; text: string } | 'down',
  login: 'token' | 'rejected' | 'unavailable' = 'token',
  notFoundCodes?: ReadonlySet<number>
): SvTransmissionDeps {
  const fetch: SvFetch = () => {
    if (answer === 'down') return Promise.reject(new Error('network'))
    return Promise.resolve({ status: answer.status, text: () => Promise.resolve(answer.text) })
  }
  return {
    auth: {
      login: () =>
        Promise.resolve(login === 'token' ? { kind: 'token', token: 't' } : { kind: login }),
      forget: () => undefined
    } as unknown as SvTransmissionDeps['auth'],
    signer: {} as SvTransmissionDeps['signer'],
    fetch,
    ...(notFoundCodes === undefined ? {} : { notFoundCodes })
  }
}
const refused = (code: string): { status: number; text: string } => ({
  status: 400,
  text: JSON.stringify({ estado: 'RECHAZADO', codigoMsg: code, descripcionMsg: 'x' })
})

describe('the consultation of a document and its absence', () => {
  it('has no code that proves absence until the sandbox says which', () => {
    expect(SvNotFoundCodes.size).toBe(0)
  })

  it.each([
    ['a rate limit', { status: 429, text: '{"mensaje":"demasiadas peticiones"}' }],
    ['a refusal of the request', { status: 400, text: '{}' }],
    ['a 404 page that is not an answer', { status: 404, text: '<html>not found</html>' }],
    ['a refusal with a code nobody knows', refused('777')],
    ['a refusal with no code', { status: 400, text: JSON.stringify({ estado: 'RECHAZADO' }) }]
  ])('is "I do not know", never "not found", for %s', async (_name, answer) => {
    const result = await consultDocument(depsOf(answer), BUILT, CONTEXT)
    expect(result.state).toBe(FiscalConsultState.UNKNOWN)
  })

  it('is "I do not know" when the login is refused (expired credentials)', async () => {
    const result = await consultDocument(
      depsOf({ status: 200, text: '{}' }, 'rejected'),
      BUILT,
      CONTEXT
    )
    expect(result.state).toBe(FiscalConsultState.UNKNOWN)
  })

  it('is no answer at all when the authority fails or cannot be reached', async () => {
    await expect(
      consultDocument(depsOf({ status: 503, text: '' }), BUILT, CONTEXT)
    ).rejects.toBeInstanceOf(SvTransportError)
    await expect(consultDocument(depsOf('down'), BUILT, CONTEXT)).rejects.toBeInstanceOf(
      SvTransportError
    )
  })

  it('is "not found" only for a refusal with a code that the authority gives for a document it never received', async () => {
    const codes = new Set([77])
    expect(
      (await consultDocument(depsOf(refused('077'), 'token', codes), BUILT, CONTEXT)).state
    ).toBe(FiscalConsultState.NOT_FOUND)
    // Another code, or the same status with another shape, stays "I do not know"
    expect(
      (await consultDocument(depsOf(refused('078'), 'token', codes), BUILT, CONTEXT)).state
    ).toBe(FiscalConsultState.UNKNOWN)
    expect(
      (await consultDocument(depsOf({ status: 429, text: '{}' }, 'token', codes), BUILT, CONTEXT))
        .state
    ).toBe(FiscalConsultState.UNKNOWN)
  })
})
