import { FiscalSubmitOutcome } from '@platform/core/domain'
import type { BuiltDocument, ProviderContext, SubmitResult } from '@platform/fiscal/sdk'

import {
  SvCodePatterns,
  SvEndpoints,
  SvEnvironmentCodes,
  SvProviderDataKeys,
  SvRejectionReasons,
  SvReturn,
  SvReturnRefusals,
  SvTimeouts,
  SvUserAgent
} from './sv-constants'
import { callSv, recordOf, SvTransportError, textOf, type SvHttpResult } from './sv-http'
import { addDays, addMonths } from './sv-invalidation'
import { classifyEventAnswer } from './sv-responses'
import { salvadorMoment } from './sv-time'
import { identityOf, type SvTransmissionDeps } from './sv-transmission'

// Signing and sending an event of return. The address and the envelope are not confirmed (`SvEndpoints.returnReception`, `SvReturn`), so it
// sends only where the owner's own send can confirm them, and it never reads an acceptance it was not given: an answer without the seal of
// the authority is never one, and a repeated generation code is asked again later (no service to consult the event is known yet).

const notSent = (reason: string): SubmitResult => ({
  outcome: FiscalSubmitOutcome.REJECTED,
  reason,
  neverSent: true
})
const unavailable: SubmitResult = { outcome: FiscalSubmitOutcome.UNAVAILABLE }

const DATE = /^\d{4}-\d{2}-\d{2}$/

interface Event {
  readonly code: string
  readonly date: string
  // The day the document it returns goods of was generated
  readonly documentDate: string
}

function eventOf(built: BuiltDocument, environment: string): Event | null {
  const identification = recordOf(built.payload['identificacion'])
  const related = built.payload['documentoRelacionado']
  const code = textOf(identification['codigoGeneracion'])
  const date = textOf(identification['fecEmi'])
  const documentDate = textOf(recordOf(Array.isArray(related) ? related[0] : null)['fechaEmision'])
  return identification['tipoEvento'] !== SvReturn.EVENT_TYPE ||
    identification['ambiente'] !== environment ||
    code === null ||
    !SvCodePatterns.GENERATION_CODE.test(code) ||
    date === null ||
    !DATE.test(date) ||
    documentDate === null ||
    !DATE.test(documentDate)
    ? null
    : { code, date, documentDate }
}

// What the day of the send says of an event (Anexo V, field 9): the term of the document, and a date at most some days ahead, never in
// the month after
function refusalOfDay(event: Event, today: string): string | null {
  if (today > addMonths(event.documentDate, SvReturn.TERM_MONTHS)) {
    return SvReturnRefusals.TERM_PASSED
  }
  return event.date > addDays(today, SvReturn.MAX_DAYS_AHEAD) ||
    event.date.slice(0, 7) > today.slice(0, 7)
    ? SvReturnRefusals.DATE_INVALID
    : null
}

// An answer that proves the request was not processed and says nothing about the event: the person who sent it learns the status
function notProcessed(answer: SvHttpResult): boolean {
  const body = recordOf(answer.json)
  return (
    SvReturn.NOT_PROCESSED_STATUSES.includes(answer.status) &&
    body['estado'] === undefined &&
    body['codigoMsg'] === undefined
  )
}

// Only a first attempt never left for sure. An earlier one may have arrived and its answer been lost, so nothing a later attempt meets
// (the day, a credential, a service that is not there) says of the event that it never left: it is asked again
export async function submitReturnEvent(
  deps: SvTransmissionDeps,
  built: BuiltDocument,
  ctx: ProviderContext
): Promise<SubmitResult> {
  const result = await sendReturnEvent(deps, built, ctx)
  return ctx.attempt > 1 &&
    result.outcome === FiscalSubmitOutcome.REJECTED &&
    result.neverSent === true
    ? unavailable
    : result
}

async function sendReturnEvent(
  deps: SvTransmissionDeps,
  built: BuiltDocument,
  ctx: ProviderContext
): Promise<SubmitResult> {
  const environment = ctx.issuer.environment
  if (!SvReturn.SENDABLE_ENVIRONMENTS.includes(environment)) {
    return notSent(SvReturnRefusals.UNCONFIRMED_ENVIRONMENT)
  }
  const identity = identityOf(ctx.issuer, ctx.credentials)
  if (identity === null) return notSent(SvRejectionReasons.CREDENTIALS_INCOMPLETE)
  const event = eventOf(built, SvEnvironmentCodes[environment])
  if (event === null) return notSent(SvRejectionReasons.DOCUMENT_INCOMPLETE)
  const today = salvadorMoment(new Date((deps.now ?? Date.now)()).toISOString()).date
  const refusal = refusalOfDay(event, today)
  if (refusal !== null) return notSent(refusal)
  const endpoints = (deps.endpoints ?? SvEndpoints)[environment]

  // The token first: the password of the private key is not sent to the signer when the authority cannot be reached
  const first = await deps.auth.login(environment, identity.nit, identity.apiPassword)
  if (first.kind === 'rejected') return notSent(SvRejectionReasons.CREDENTIALS_REJECTED)
  if (first.kind === 'unavailable') return unavailable
  const signed = await deps.signer.sign({
    nit: identity.nit,
    privateKeyPassword: identity.privateKeyPassword,
    document: built.payload
  })
  if (signed.kind === 'unavailable') return unavailable
  if (signed.kind === 'rejected') return notSent(SvRejectionReasons.SIGNING_CREDENTIALS_REJECTED)

  // One more call with a new token when the authority says the one it has is not good
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const login = await deps.auth.login(environment, identity.nit, identity.apiPassword)
    if (login.kind === 'rejected') return notSent(SvRejectionReasons.CREDENTIALS_REJECTED)
    if (login.kind === 'unavailable') return unavailable
    let answer: SvHttpResult
    try {
      answer = await callSv(
        deps.fetch,
        `${endpoints.baseUrl}${endpoints.returnReception}`,
        {
          method: 'POST',
          headers: {
            Authorization: login.token,
            'Content-Type': 'application/json',
            'User-Agent': deps.userAgent ?? SvUserAgent
          },
          body: JSON.stringify({
            ambiente: SvEnvironmentCodes[environment],
            // A number of the shipment at the discretion of the issuer: an event has no control number, so it comes from its code
            idEnvio: Number.parseInt(event.code.slice(0, 7), 16),
            version: SvReturn.VERSION,
            tipoDte: SvReturn.EVENT_TYPE,
            documento: signed.jws,
            codigoGeneracion: event.code
          })
        },
        deps.receptionTimeoutMs ?? SvTimeouts.RECEPTION_MS
      )
    } catch (error) {
      if (error instanceof SvTransportError) return unavailable
      throw error
    }
    if (notProcessed(answer)) {
      return notSent(`${SvReturnRefusals.UNEXPECTED_STATUS}${answer.status}`)
    }
    const reading = classifyEventAnswer(answer.status, answer.json)
    if (reading.kind === 'token') {
      deps.auth.forget(environment, identity.nit, identity.apiPassword, login.token)
      continue
    }
    if (reading.kind === 'credentials') return notSent(SvRejectionReasons.CREDENTIALS_REJECTED)
    if (reading.kind === 'rejected') {
      return { outcome: FiscalSubmitOutcome.REJECTED, reason: reading.code, response: reading.body }
    }
    if (reading.kind !== 'accepted') return unavailable
    // An answer that names another record is no acceptance of this event
    const named = textOf(reading.body['codigoGeneracion'])
    if (named !== null && named.toUpperCase() !== event.code) return unavailable
    return {
      outcome: FiscalSubmitOutcome.ACCEPTED,
      externalNumber: event.code,
      providerData: {
        [SvProviderDataKeys.GENERATION_CODE]: event.code,
        [SvProviderDataKeys.RECEPTION_SEAL]: reading.seal,
        [SvProviderDataKeys.ISSUE_DATE]: event.date,
        [SvProviderDataKeys.PROCESSED_AT]: reading.receivedAtTexts[0] ?? null,
        // The signed event the authority received: the evidence of what was sent
        [SvProviderDataKeys.SIGNED_DOCUMENT]: signed.jws
      },
      response: reading.body
    }
  }
  return unavailable
}
