import * as Sentry from '@sentry/nestjs'

import {
  REPORTED_REQUEST_HEADERS,
  safeTraceHeader,
  scrubBreadcrumb,
  scrubEvent,
  scrubSpan,
  TRACES_SAMPLE_RATE
} from './sentry-scrub'

export interface SentryOptions {
  dsn: string | undefined
  environment: string
  release: string | undefined
  // For the specs: what captures the envelopes instead of the network
  transport?: Sentry.NodeOptions['transport']
}

// Only the deployed environments report: a laptop, the tests and the CI runs must not, even when a
// DSN is in their environment
const REPORTING_ENVIRONMENTS: readonly string[] = ['staging', 'production']

// Expected business errors are already logged and are not incidents
export const SENTRY_IGNORED_ERRORS: readonly string[] = ['PlatformException', 'ThrottlerException']

export { TRACES_SAMPLE_RATE }

// The last gate, and an allowlist too: only these kinds of item have a hook of ours that rebuilds them (`client_report` is counters).
// Logs, metrics, check-ins, feedback, attachments, sessions and whatever a later SDK adds go past every hook, so they do not leave.
export const SENT_ITEMS: ReadonlySet<string> = new Set(['event', 'span', 'client_report'])

function onlyScrubbedItems(
  create: NonNullable<Sentry.NodeOptions['transport']>
): NonNullable<Sentry.NodeOptions['transport']> {
  return options => {
    const inner = create(options)
    return {
      flush: timeout => inner.flush(timeout),
      send: envelope => {
        const [headers, items] = envelope
        // An error event has no type; an item called "event" that has one never passed by `beforeSend`
        const kept = (items as [{ type: string }, unknown][]).filter(
          ([item, payload]) =>
            SENT_ITEMS.has(item.type) &&
            (item.type !== 'event' || (payload as { type?: unknown }).type === undefined)
        )
        if (kept.length === 0) return Promise.resolve({})
        return inner.send([headers, kept] as typeof envelope)
      }
    }
  }
}

// Called first thing by the instrument file of each app
export function initSentry({ dsn, environment, release, transport }: SentryOptions): boolean {
  if (dsn === undefined || !REPORTING_ENVIRONMENTS.includes(environment)) return false
  const client = Sentry.init({
    dsn,
    environment,
    ...(release !== undefined && { release }),
    transport: onlyScrubbedItems(transport ?? Sentry.makeNodeTransport),
    // Said here because the static lifecycle does not call `beforeSendSpan`, and only warns about it in a debug build
    traceLifecycle: 'stream',
    // Said here so that no variable of the environment decides them: the Spotlight sidecar is sent every envelope before the gate,
    // and the debug log prints them
    spotlight: false,
    debug: false,
    // Decided here and only here: the answer is 1 or 0, so what a caller says in `sentry-trace` and `baggage` cannot force a trace
    tracesSampler: () => (Math.random() < TRACES_SAMPLE_RATE ? 1 : 0),
    // No trace header leaves with a call of ours: the storage, the providers and the carriers are third parties
    tracePropagationTargets: [],
    // The hooks that run with spans streamed (the default): `beforeSendTransaction` is ignored there
    beforeSend: scrubEvent,
    beforeSendSpan: scrubSpan,
    beforeBreadcrumb: scrubBreadcrumb,
    // Nothing writes them today; no hook of ours would read what one wrote
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    // Not collected at all, so that the hooks are the second guard and not the only one
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { allow: [...REPORTED_REQUEST_HEADERS] },
        response: false
      },
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false
    },
    // A session goes past every hook and names the person of the scope
    integrations: defaults => defaults.filter(integration => integration.name !== 'ProcessSession'),
    ignoreErrors: [...SENTRY_IGNORED_ERRORS]
  })
  // The header of an envelope is written past every hook above, with the transaction as it was started and what a caller sent
  client?.on('beforeEnvelope', ([headers]) => {
    const header = headers as { trace?: Record<string, unknown> }
    if (header.trace === undefined) return
    const publicKey = client.getDsn()?.publicKey
    header.trace = safeTraceHeader(header.trace, { publicKey, environment, release })
  })
  return true
}
