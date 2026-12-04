import { isIP } from 'node:net'

import { z } from 'zod'

import { E2eMagicLinkLimit, E2eUserRateLimit } from '@platform/core/auth'
import {
  emptyAsUnset,
  isDeployedEnvironment,
  LOCAL_HOSTNAMES,
  nodeEnvSchema
} from '@platform/core/env-rules'
import { ApiPoolConnectTimeout, JobLockTimeout } from '@platform/core/errors'
import { isBase64UrlOfBytes, PushLimits } from '@platform/core/notifications'
import { StorageRequestTimeouts } from '@platform/core/storage'

import { dsrPublicFlowReady } from '../compliance/compliance-constants'

import { DURATION_PATTERN, durationToSeconds } from './duration'

// Whether a host is on a private network: parsed, never matched by prefix ("10.example.com" and "127.0.0.1.nip.io" are public names). An IPv4
// address is private in the ranges of RFC 1918 and the loopback; an IPv6 one only for the loopback, the unique local (fc00::/7) and the link
// local (fe80::/10); a name is private when it has no dot (a container), or ends in `.internal` or `.local`, or is a local hostname.
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  const kind = isIP(host)
  if (kind === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number)
    // The loopback, RFC 1918 and the link-local range (169.254/16, like fe80::/10 in IPv6); 0.0.0.0 is no address of a service
    return (
      a === 127 ||
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254)
    )
  }
  if (kind === 6) {
    const lower = host.toLowerCase()
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)
  }
  return !host.includes('.') || host.endsWith('.internal') || host.endsWith('.local')
}

// Platform-level variables only. Channel credentials are per store and live encrypted in
// ChannelConnection.credentials. Optional variables stay undefined when unset: an empty string
// would fail the url and email validators, so .env.example comments them out.
// The placeholder values .env.example ships with. They are fine on a laptop and must never reach
// a deployed environment, where they would protect the channel credentials with a public key.
const PLACEHOLDER_JWT_SECRET_PREFIX = 'change-me'
const PLACEHOLDER_ENCRYPTION_KEY = /^0{64}$/
const MAX_SESSION_MAX_AGE_SECONDS = 365 * 86_400
// A bare address or "Name <address>", the form providers like Resend accept and customers see.
const SENDER_WITH_NAME = /^([^<>"\r\n]{1,100}?)\s*<([^<>\s]+)>$/
const senderAddress = z.string().refine(value => {
  const trimmed = value.trim()
  const address = SENDER_WITH_NAME.exec(trimmed)?.[2] ?? trimmed
  return z.email().safeParse(address).success
}, 'must be an email address or "Name <email>"')

// A display name that is safe inside quotes in a header (`senderOf` quotes it): no quote, backslash,
// angle bracket, @ (it would read as an address) or control character
const senderName = z
  .string()
  .trim()
  .min(1)
  .max(70)
  .regex(/^[^<>"\\@\p{Cc}]+$/u, 'a name with no < > " @ \\ or control characters')

const duration = (
  fallback: string
): z.ZodPipe<z.ZodDefault<z.ZodString>, z.ZodTransform<number, string>> =>
  z
    .string()
    .regex(DURATION_PATTERN, 'use a number and s, m, h or d (for example 15m)')
    .default(fallback)
    .transform(durationToSeconds)

// The processes of the platform: the api holds the sockets, the worker runs the jobs
export const AppRoles = { API: 'api', WORKER: 'worker' } as const

// A limit of the storage in ms. A blank variable is the same as none
const storageTimeoutMs = (fallback: number, min: number = StorageRequestTimeouts.MIN_MS) =>
  z.preprocess(
    value => (value === '' ? undefined : value),
    z.coerce.number().int().min(min).max(StorageRequestTimeouts.MAX_MS).default(fallback)
  )

export const envSchema = z
  .object({
    NODE_ENV: nodeEnvSchema,
    APP_ROLE: z.enum([AppRoles.API, AppRoles.WORKER]).default(AppRoles.API),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    API_URL: z.url(),
    FRONTEND_URL: z.url().default('http://localhost:3000'),
    // Where the built widget script is served from: the snippet of a store points at it
    WIDGET_SCRIPT_URL: z.url().default('http://localhost:4173/widget.js'),
    COMMIT_SHA: z.string().optional(),

    // Database
    DATABASE_URL: z.url(),
    DATABASE_REPLICA_URL: z.url().optional(),
    // How long the api waits for a free connection of the pool before it answers 503 DATABASE_BUSY (ms). Never under the 5 s a tenant transaction
    // waits (ApiPoolConnectTimeout.MIN_MS). The worker ignores it. A blank variable is the same as none
    DATABASE_POOL_CONNECT_TIMEOUT_MS: z.preprocess(
      value => (value === '' ? undefined : value),
      z.coerce
        .number()
        .int()
        .min(ApiPoolConnectTimeout.MIN_MS)
        .max(ApiPoolConnectTimeout.MAX_MS)
        .default(ApiPoolConnectTimeout.DEFAULT_MS)
    ),

    // The signing service some fiscal providers need (an application of the tax authority's own, which holds the certificate and runs only on a
    // private network): its address. Without it a provider that needs one is not offered. No credentials in the address.
    // A blank variable (a compose file that passes it through) is the same as none
    FISCAL_SIGNER_URL: z.preprocess(
      value => (value === '' ? undefined : value),
      z
        .url()
        .refine(
          value => {
            try {
              const parsed = new URL(value)
              return (
                (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
                parsed.username === '' &&
                parsed.password === ''
              )
            } catch {
              return false
            }
          },
          { message: 'an http or https address with no credentials' }
        )
        .optional()
    ),

    // Redis
    REDIS_URL: z.url(),
    REDIS_QUEUE_URL: z.url().optional(),
    // Namespaces the queue keys in Redis. Two stacks that share one Redis and have different databases
    // MUST differ here, or each worker takes the jobs of the other (BullMQ defaults to "bull").
    QUEUE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/)
      .optional(),

    // Auth: login is a magic link, so there are no passwords and no OAuth credentials
    JWT_SECRET: z.string().min(32),
    // The key that hashes the address of a visitor who answers the cookie banner (`cookie_consents.ip_hash`, Step 7.2-K2): its own secret,
    // so that a leak of the signing secret does not also give the addresses back by brute force. A deployed environment must set it (it
    // must not be JWT_SECRET or CREDENTIALS_ENCRYPTION_KEY); a laptop or a test run may leave it out (an empty value counts as left out) and the
    // key is derived from JWT_SECRET, as before. Generate with `openssl rand -hex 32`. Each hash it makes names the key by a digest of the
    // key, so rotating it is only setting a new value: rows before keep the name of the old key.
    CONSENT_HASH_KEY: z.preprocess(
      value => (value === '' ? undefined : value),
      z.string().min(32).optional()
    ),
    // The key that signs the one-click unsubscribe link of the notification emails (Step 7.3, B6b-3b2b): its own secret and its own domain label, never
    // JWT_SECRET by itself, so that a link cannot be forged from the session secret and a session token cannot be made from this key. A deployed
    // environment must set it (not JWT_SECRET, not CREDENTIALS_ENCRYPTION_KEY, not CONSENT_HASH_KEY, not the placeholder); a laptop or a test run may leave it
    // out (an empty value counts as left out) and a key is derived from JWT_SECRET with a label of its own. Generate with `openssl rand -hex 32`.
    UNSUBSCRIBE_TOKEN_KEY: z.preprocess(
      value => (value === '' ? undefined : value),
      z.string().min(32).optional()
    ),
    // The key that signed the unsubscribe links BEFORE a rotation of UNSUBSCRIBE_TOKEN_KEY: it only VERIFIES, it never signs, so that a link
    // already in somebody's mailbox keeps working while the new key signs the new ones. Optional everywhere; remove it once the old links are
    // not worth keeping (the emails have no expiry, so that is the owner's call). Same rules as the current key: at least 32 characters, a
    // value of its own (checked below, and the value is never printed).
    UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: z.preprocess(
      value => (value === '' ? undefined : value),
      z.string().min(32).optional()
    ),
    // The key of the blind index of the seller of a purchase from an excluded subject (`excluded_subject_purchases.seller_document_hash`, Step
    // 7.2): its own secret, never the key of the credentials (that one rotates and the index would stop finding anyone). A deployed environment
    // must set it (not JWT_SECRET, CREDENTIALS_ENCRYPTION_KEY, CONSENT_HASH_KEY or UNSUBSCRIBE_TOKEN_KEY, not the placeholder): a key derived
    // from JWT_SECRET would stop finding every seller, silently, the day that secret rotates. A laptop or a test run may leave it out (an empty
    // value counts as left out). Rotating it is setting a new value: the nightly sweep makes the hashes again (docs/CREDENTIALS_KEY_ROTATION_RUNBOOK.md).
    SELLER_INDEX_KEY: z.preprocess(
      value => (value === '' ? undefined : value),
      z.string().min(32).optional()
    ),
    // The bearer token a scraper of `GET /metrics` must carry (B5). A deployed environment that sets none answers 404 on that route (closed
    // by default: the figures name routes, queues and processes); a laptop or a test run may leave it out and the route stays open there.
    // At least 32 characters, a value of its own (checked below, and the value is never printed). Generate with `openssl rand -hex 32`.
    METRICS_BEARER_TOKEN: z.preprocess(
      value => (value === '' ? undefined : value),
      z.string().min(32).optional()
    ),
    // Written as "15m" or "7d", read by the code in seconds
    JWT_EXPIRES_IN: duration('15m'),
    REFRESH_TOKEN_EXPIRES_IN: duration('7d'),
    // How long a login lasts at most, however often its refresh token is used (sliding refresh has
    // no end of its own). Checked below: it cannot be shorter than one refresh token.
    SESSION_MAX_AGE: duration('30d'),
    // Reverse proxies in front of the api whose X-Forwarded-For is trusted (0 = none, the laptop).
    // The rate limits are per client IP, so a wrong value makes every client look like the proxy:
    // a deployed environment must say it (checked below), and the laptop default is applied after.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),

    // How long the transaction of a job of the worker waits for a lock before it fails and its queue retries it (the api has its
    // own, set on its role). Unset = JobLockTimeout.MS; the api ignores it.
    // An empty value (a template that always exports the variable) is the same as unset, like the other optional numbers
    JOB_LOCK_TIMEOUT_MS: z.preprocess(
      value => (value === '' ? undefined : value),
      z.coerce.number().int().min(JobLockTimeout.MIN_MS).max(JobLockTimeout.MAX_MS).optional()
    ),

    // Encryption at rest for ChannelConnection.credentials and ApiKey secrets (AES-256-GCM)
    CREDENTIALS_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/), // 32 bytes, hex
    // The key that sealed the fiscal values before a rotation (Step 7.3-S11b): held only until the re-seal has run and been checked (the
    // runbook of the rotation), then removed. It opens, it never seals. Absent in normal operation.
    CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .optional(),

    // Storage (S3-compatible; SeaweedFS locally)
    AWS_REGION: z.string().default('us-east-1'),
    AWS_ACCESS_KEY_ID: z.string().trim().min(1),
    AWS_SECRET_ACCESS_KEY: z.string().trim().min(1),
    S3_BUCKET: z.string().trim().min(1),
    S3_ENDPOINT: z.url().optional(), // Local / non-AWS endpoint
    S3_FORCE_PATH_STYLE: z.stringbool().default(false), // true for SeaweedFS
    // How long the storage is waited for, in ms (StorageTimeouts says what each one covers). A blank variable is the same as none
    S3_CONNECTION_TIMEOUT_MS: storageTimeoutMs(StorageRequestTimeouts.DEFAULTS.connectionMs),
    S3_IDLE_TIMEOUT_MS: storageTimeoutMs(
      StorageRequestTimeouts.DEFAULTS.idleMs,
      StorageRequestTimeouts.IDLE_MIN_MS
    ),
    S3_OPERATION_TIMEOUT_MS: storageTimeoutMs(StorageRequestTimeouts.DEFAULTS.operationMs),
    S3_COPY_TIMEOUT_MS: storageTimeoutMs(StorageRequestTimeouts.DEFAULTS.copyMs),

    // Email
    // Resend when RESEND_API_KEY is set, otherwise SMTP (Mailpit) when SMTP_URL is: the key wins, so
    // moving to Resend is only setting it. Deployed environments need the key (see the check below).
    // min(1): "RESEND_API_KEY=" in a file is a mistake, not a key, and must not count as set
    RESEND_API_KEY: z.string().min(1).optional(),
    SMTP_URL: z.url().optional(),
    RESEND_WEBHOOK_SECRET: z.string().min(1).optional(),
    EMAIL_FROM: senderAddress.default('Omnichannel Platform <noreply@platform.local>'),
    // The name shown with a bare EMAIL_FROM (ignored when EMAIL_FROM has its own): a value that
    // `source` and `docker --env-file` read without quotes cannot hold the `Name <address>` form
    EMAIL_FROM_NAME: senderName.optional(),

    // Observability
    SENTRY_DSN: z.url().optional(),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

    // Push
    VAPID_PUBLIC_KEY: emptyAsUnset,
    VAPID_PRIVATE_KEY: emptyAsUnset,

    // Virus scanning
    CLAMAV_HOST: z.string().default('localhost'),
    CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),

    // Row-Level Security (Step 7.1): whether every request of the api runs in one transaction that carries its tenant context
    // (`TenantContextInterceptor`). Off, a request behaves as before. It is turned on with the CI job of phase 6, then where the
    // owner decides, and only after the routes that call something outside the database say so with @NoTenantTransaction.
    RLS_CONTEXT: z.stringbool().default(false),

    // The same guard for the worker (RLS phase 5): with it on, a query of the worker on a table with a policy, made outside a
    // JobContext (a model operation or a raw statement), throws instead of answering no rows. Off until every access of the worker has
    // its context (the baseline of scripts/rls-worker-baseline.json is empty); the specs of the worker turn it on for themselves.
    // It is turned on for good with the step that takes BYPASSRLS from the role of the worker.
    WORKER_RLS_CONTEXT: z.stringbool().default(false),

    // Several files in one message to a customer (each channel declares how many it takes). Off until the
    // interface offers it and a real test with the providers passes: with it off a message carries one file.
    OUTBOUND_MULTI_FILE_ENABLED: z.stringbool().default(false),

    // The limit of magic links per address, raised for the browser suite alone: a number between the real limit
    // and a bound, never "no limit". A deployed or development environment refuses it (checked below); the limit
    // of the code stays the one every other environment runs with.
    E2E_MAGIC_LINK_LIMIT: z.preprocess(
      value => (value === '' ? undefined : value),
      z.coerce.number().int().min(E2eMagicLinkLimit.min).max(E2eMagicLinkLimit.max).optional()
    ),

    // The general budget of a person (AuthenticatedUserRateLimit), raised for the browser suite alone, like the magic link above: a
    // number between the real limit and a bound, never "no limit", refused outside NODE_ENV=test (checked below).
    E2E_USER_RATE_LIMIT: z.preprocess(
      value => (value === '' ? undefined : value),
      z.coerce.number().int().min(E2eUserRateLimit.min).max(E2eUserRateLimit.max).optional()
    ),

    // A channel plugin of the suites answers on this machine over http, which a `commandsUrl` is never allowed to do (TDD_10 §6.7). Off
    // by default, and any environment but NODE_ENV=test refuses it (checked below). Only the word `true` turns it on.
    PLUGIN_ALLOW_LOCAL_COMMANDS_URL: z
      .stringbool({ truthy: ['true'], falsy: ['false'] })
      .default(false),

    // Bull Board and the dead-letter tooling: a JWT plus this allowlist (empty = nobody)
    BULL_BOARD_ENABLED: z.stringbool().default(false),
    // The public intake of data subject requests (POST /compliance/dsr and /verify) is off until the deadline alert of Step 7.2-H2
    // exists: a request that expires unnoticed is a legal risk (owner decision of the coordinator)
    DSR_PUBLIC_INTAKE_ENABLED: z.stringbool().default(false),
    // The nightly sweep that binds the sealed values stored before the binding (Step 7.3-S18). Since PR 4 it NO LONGER decides what is
    // written: every bound column is written with its associated data whatever this says, the readers refuse format 1 and the database refuses it.
    // ON: the worker's sweep (05:15 UTC) binds what is stored and counts what is left (`pendingBinding`); OFF, the default: it queues nothing.
    // The order of the deploy of PR 4 is in docs/CREDENTIALS_KEY_ROTATION_RUNBOOK.md (sweep with the build BEFORE, count zero, then the build of PR 4).
    // Before 2026-11-29 it was called SEALED_BINDING_SWEEP_ENABLED
    SEALED_BINDING_ENABLED: z.stringbool().default(false),
    // The name this switch had in the first PR of the step, never deployed: it is IGNORED, and its presence is only told at start (a deployment
    // that has it set to true would otherwise believe it binds)
    SEALED_BINDING_SWEEP_ENABLED: z.string().optional(),
    // The daily cleanup deletes the answers to the cookie banner older than `PlatformCleanup.COOKIE_CONSENT_RETENTION_DAYS` only with this on.
    // It is off until the owner decides the window: the sweep destroys evidence of consent for good (Step 7.2-K2)
    COOKIE_CONSENT_RETENTION_ENABLED: z.stringbool().default(false),
    BULL_BOARD_ADMIN_EMAILS: z
      .string()
      .default('')
      .transform(list =>
        list
          .split(',')
          .map(email => email.trim().toLowerCase())
          .filter(email => email.length > 0)
      )
      .pipe(z.array(z.email())),

    // Read only by the owner bootstrap, which validates that they are present
    SEED_OWNER_EMAIL: z.email().optional(),
    SEED_OWNER_NAME: z.string().optional(),
    SEED_ORGANIZATION_NAME: z.string().optional(),
    SEED_STORE_NAME: z.string().optional()
  })
  .check(ctx => {
    const env = ctx.value
    const isDeployed = isDeployedEnvironment(env.NODE_ENV)
    if (env.NODE_ENV !== 'test' && env.E2E_MAGIC_LINK_LIMIT !== undefined) {
      // A looser limit would let anyone mail-bomb an address from many IPs
      ctx.issues.push({
        code: 'custom',
        message:
          'E2E_MAGIC_LINK_LIMIT is for NODE_ENV=test only: any other environment keeps the real limit',
        path: ['E2E_MAGIC_LINK_LIMIT'],
        input: env.E2E_MAGIC_LINK_LIMIT
      })
    }
    if (env.NODE_ENV !== 'test' && env.E2E_USER_RATE_LIMIT !== undefined) {
      // A looser budget would let one token be used without bound
      ctx.issues.push({
        code: 'custom',
        message:
          'E2E_USER_RATE_LIMIT is for NODE_ENV=test only: any other environment keeps the real limit',
        path: ['E2E_USER_RATE_LIMIT'],
        input: env.E2E_USER_RATE_LIMIT
      })
    }
    if (env.NODE_ENV !== 'test' && env.PLUGIN_ALLOW_LOCAL_COMMANDS_URL) {
      // The rule that a plugin is called only on the public internet is what keeps a store's plugin off our own network
      ctx.issues.push({
        code: 'custom',
        message:
          'PLUGIN_ALLOW_LOCAL_COMMANDS_URL is for NODE_ENV=test only: any other environment calls plugins on the public internet alone',
        path: ['PLUGIN_ALLOW_LOCAL_COMMANDS_URL'],
        input: env.PLUGIN_ALLOW_LOCAL_COMMANDS_URL
      })
    }
    if (env.PLUGIN_ALLOW_LOCAL_COMMANDS_URL && env.RESEND_API_KEY !== undefined) {
      // NODE_ENV=test is also what a copy of the CI settings carries: a real mail transport means a real deployment, where a plugin url
      // on the machine of the platform is never accepted
      ctx.issues.push({
        code: 'custom',
        message:
          'PLUGIN_ALLOW_LOCAL_COMMANDS_URL cannot be set where mail is really sent (RESEND_API_KEY is set)',
        path: ['PLUGIN_ALLOW_LOCAL_COMMANDS_URL'],
        input: env.PLUGIN_ALLOW_LOCAL_COMMANDS_URL
      })
    }
    if (env.E2E_MAGIC_LINK_LIMIT !== undefined && env.RESEND_API_KEY !== undefined) {
      // NODE_ENV=test is also what a copy of the CI settings carries: a real mail transport means real inboxes
      ctx.issues.push({
        code: 'custom',
        message:
          'E2E_MAGIC_LINK_LIMIT cannot be set where mail is really sent (RESEND_API_KEY is set)',
        path: ['E2E_MAGIC_LINK_LIMIT'],
        input: env.E2E_MAGIC_LINK_LIMIT
      })
    }
    const previousUnsubscribe = env.UNSUBSCRIBE_TOKEN_KEY_PREVIOUS
    if (previousUnsubscribe !== undefined) {
      // In every environment: a previous key that is another secret of the platform, the current key or the placeholder is a mistake that
      // would let that secret verify (or, for the current key, hide that nothing was rotated)
      if (
        previousUnsubscribe === env.UNSUBSCRIBE_TOKEN_KEY ||
        previousUnsubscribe === env.JWT_SECRET ||
        previousUnsubscribe === env.CREDENTIALS_ENCRYPTION_KEY ||
        previousUnsubscribe === env.CONSENT_HASH_KEY ||
        previousUnsubscribe.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX)
      ) {
        ctx.issues.push({
          code: 'custom',
          message:
            'UNSUBSCRIBE_TOKEN_KEY_PREVIOUS must be the key before the rotation of UNSUBSCRIBE_TOKEN_KEY: not the current key, not JWT_SECRET, CREDENTIALS_ENCRYPTION_KEY or CONSENT_HASH_KEY, not the placeholder',
          path: ['UNSUBSCRIBE_TOKEN_KEY_PREVIOUS'],
          // Never the value: it is a secret, and an issue travels in error objects and ends in logs
          input: undefined
        })
      }
    }
    const previous = env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS
    if (previous !== undefined) {
      // A previous key equal to the current one, or the placeholder, is a mistake of the rotation: refuse to start (the value is not echoed)
      if (
        previous.toLowerCase() === env.CREDENTIALS_ENCRYPTION_KEY.toLowerCase() ||
        PLACEHOLDER_ENCRYPTION_KEY.test(previous)
      ) {
        ctx.issues.push({
          code: 'custom',
          message:
            'CREDENTIALS_ENCRYPTION_KEY_PREVIOUS must be the key before the rotation: not the current key and not the placeholder',
          path: ['CREDENTIALS_ENCRYPTION_KEY_PREVIOUS'],
          input: '[redacted]'
        })
      }
    }
    if (env.SESSION_MAX_AGE > MAX_SESSION_MAX_AGE_SECONDS) {
      // Far enough to be no cap at all, and past a point where Date overflows into an invalid date,
      // which would fail every login with an error nobody can read
      ctx.issues.push({
        code: 'custom',
        message: 'SESSION_MAX_AGE cannot be longer than 365 days',
        path: ['SESSION_MAX_AGE'],
        input: env.SESSION_MAX_AGE
      })
    }
    if (env.SESSION_MAX_AGE < env.REFRESH_TOKEN_EXPIRES_IN) {
      ctx.issues.push({
        code: 'custom',
        message: 'SESSION_MAX_AGE cannot be shorter than REFRESH_TOKEN_EXPIRES_IN',
        path: ['SESSION_MAX_AGE'],
        input: env.SESSION_MAX_AGE
      })
    }
    if (env.RESEND_API_KEY === undefined && (isDeployed || env.SMTP_URL === undefined)) {
      // One message, the one that applies: a laptop may use Mailpit, a deployed environment may not
      ctx.issues.push({
        code: 'custom',
        message: isDeployed
          ? 'a deployed environment sends through Resend: RESEND_API_KEY is required'
          : 'set RESEND_API_KEY, or SMTP_URL to send through Mailpit',
        path: ['RESEND_API_KEY'],
        input: env.RESEND_API_KEY
      })
    }
    // The public intake of data requests promises what only the finished flow of Step 7.2-H2b delivers (the sweep exists since H2b-1; the alert
    // of day 25 and the rest do not): turning it on before takes requests nobody can finish (api and worker refuse to start)
    if (env.DSR_PUBLIC_INTAKE_ENABLED && !dsrPublicFlowReady()) {
      ctx.issues.push({
        code: 'custom',
        message:
          'DSR_PUBLIC_INTAKE_ENABLED needs the whole data request flow (Step 7.2-H2b); keep it false until then',
        path: ['DSR_PUBLIC_INTAKE_ENABLED'],
        input: env.DSR_PUBLIC_INTAKE_ENABLED
      })
    }
    // One key without the other: the push would be off with nothing saying why
    if ((env.VAPID_PUBLIC_KEY === undefined) !== (env.VAPID_PRIVATE_KEY === undefined)) {
      ctx.issues.push({
        code: 'custom',
        message: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are set together or not at all',
        path: ['VAPID_PRIVATE_KEY'],
        input: env.VAPID_PRIVATE_KEY
      })
    }
    if (
      env.VAPID_PUBLIC_KEY !== undefined &&
      env.VAPID_PRIVATE_KEY !== undefined &&
      !(
        isBase64UrlOfBytes(env.VAPID_PUBLIC_KEY, PushLimits.VAPID_PUBLIC_BYTES) &&
        isBase64UrlOfBytes(env.VAPID_PRIVATE_KEY, PushLimits.VAPID_PRIVATE_BYTES)
      )
    ) {
      ctx.issues.push({
        code: 'custom',
        message: 'the VAPID keys must be a pair made by web-push generate-vapid-keys',
        path: ['VAPID_PRIVATE_KEY'],
        input: env.VAPID_PRIVATE_KEY
      })
    }
    if (!isDeployed) return
    if (env.TRUST_PROXY_HOPS === undefined) {
      // Behind a proxy a missing value is not an error anywhere else: every client would share the
      // address of the proxy, and a handful of logins a minute would lock everybody out
      ctx.issues.push({
        code: 'custom',
        message:
          'a deployed environment must say how many proxies are in front of it: TRUST_PROXY_HOPS (the number of proxies that add to X-Forwarded-For, 0 if the api is reached directly)',
        path: ['TRUST_PROXY_HOPS'],
        input: env.TRUST_PROXY_HOPS
      })
    }
    // The signing service holds no authentication and receives the password of a private key: over plain http it may be only on a private
    // network (a loopback or private address, a name with no dot as a container has, or `.internal` / `.local`); otherwise https
    if (env.FISCAL_SIGNER_URL !== undefined) {
      const signer = new URL(env.FISCAL_SIGNER_URL)
      if (signer.protocol === 'http:' && !isPrivateHost(signer.hostname)) {
        ctx.issues.push({
          code: 'custom',
          message:
            'a deployed environment reaches the signing service over https, or over http only on a private network',
          path: ['FISCAL_SIGNER_URL'],
          input: env.FISCAL_SIGNER_URL
        })
      }
      // A fiscal provider must not issue real documents until the owner authorizes production (Step 4B.7c-8): the real environment needs its own
      // configuration, apart from the sandbox's
      if (env.NODE_ENV === 'production') {
        ctx.issues.push({
          code: 'custom',
          message:
            'the fiscal signing service is not allowed in production until the owner authorizes it (Step 4B.7c-8)',
          path: ['FISCAL_SIGNER_URL'],
          input: env.FISCAL_SIGNER_URL
        })
      }
    }
    const frontend = new URL(env.FRONTEND_URL)
    if (frontend.protocol !== 'https:' || LOCAL_HOSTNAMES.includes(frontend.hostname)) {
      // The magic links point there: a link to localhost, or over plain http, is a broken login at best
      ctx.issues.push({
        code: 'custom',
        message: 'a deployed environment needs the public https address of the web app',
        path: ['FRONTEND_URL'],
        input: env.FRONTEND_URL
      })
    }
    const widgetScript = new URL(env.WIDGET_SCRIPT_URL)
    if (widgetScript.protocol !== 'https:' || LOCAL_HOSTNAMES.includes(widgetScript.hostname)) {
      // The snippet of every store points there: a script on localhost, or over plain http (blocked on
      // an https site), is a widget that never loads
      ctx.issues.push({
        code: 'custom',
        message: 'a deployed environment needs the public https address of the widget script',
        path: ['WIDGET_SCRIPT_URL'],
        input: env.WIDGET_SCRIPT_URL
      })
    }
    if (
      env.CONSENT_HASH_KEY === undefined ||
      env.CONSENT_HASH_KEY === env.JWT_SECRET ||
      env.CONSENT_HASH_KEY === env.CREDENTIALS_ENCRYPTION_KEY ||
      env.CONSENT_HASH_KEY.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX)
    ) {
      // Its own key, never the signing secret and never the placeholder of `.env.example`
      ctx.issues.push({
        code: 'custom',
        message:
          'a deployed environment needs its own CONSENT_HASH_KEY (at least 32 characters, not JWT_SECRET or CREDENTIALS_ENCRYPTION_KEY, not the placeholder)',
        path: ['CONSENT_HASH_KEY'],
        // Never the value: it is a secret, and an issue travels in error objects and ends in logs
        input: undefined
      })
    }
    if (
      env.UNSUBSCRIBE_TOKEN_KEY === undefined ||
      env.UNSUBSCRIBE_TOKEN_KEY === env.JWT_SECRET ||
      env.UNSUBSCRIBE_TOKEN_KEY === env.CREDENTIALS_ENCRYPTION_KEY ||
      env.UNSUBSCRIBE_TOKEN_KEY === env.CONSENT_HASH_KEY ||
      env.UNSUBSCRIBE_TOKEN_KEY.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX)
    ) {
      ctx.issues.push({
        code: 'custom',
        message:
          'a deployed environment needs its own UNSUBSCRIBE_TOKEN_KEY (at least 32 characters, not JWT_SECRET, CREDENTIALS_ENCRYPTION_KEY or CONSENT_HASH_KEY, not the placeholder)',
        path: ['UNSUBSCRIBE_TOKEN_KEY'],
        // Never the value: it is a secret, and an issue travels in error objects and ends in logs
        input: undefined
      })
    }
    if (
      env.SELLER_INDEX_KEY === undefined ||
      // A value of its own, in any case, and never one that another key holds or held (the previous keys are values to be discarded)
      [
        env.JWT_SECRET,
        env.CREDENTIALS_ENCRYPTION_KEY,
        env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS,
        env.CONSENT_HASH_KEY,
        env.UNSUBSCRIBE_TOKEN_KEY,
        env.UNSUBSCRIBE_TOKEN_KEY_PREVIOUS
      ].some(other => other?.toLowerCase() === env.SELLER_INDEX_KEY?.toLowerCase()) ||
      env.SELLER_INDEX_KEY.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX)
    ) {
      ctx.issues.push({
        code: 'custom',
        message:
          'a deployed environment needs its own SELLER_INDEX_KEY (at least 32 characters, not JWT_SECRET, CREDENTIALS_ENCRYPTION_KEY, CONSENT_HASH_KEY or UNSUBSCRIBE_TOKEN_KEY, not the placeholder)',
        path: ['SELLER_INDEX_KEY'],
        // Never the value: it is a secret, and an issue travels in error objects and ends in logs
        input: undefined
      })
    }
    if (env.JWT_SECRET.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX)) {
      ctx.issues.push({
        code: 'custom',
        message: 'JWT_SECRET is the .env.example placeholder',
        path: ['JWT_SECRET'],
        input: env.JWT_SECRET
      })
    }
    if (
      env.METRICS_BEARER_TOKEN !== undefined &&
      (env.METRICS_BEARER_TOKEN.startsWith(PLACEHOLDER_JWT_SECRET_PREFIX) ||
        [
          env.JWT_SECRET,
          env.CREDENTIALS_ENCRYPTION_KEY,
          env.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS,
          env.CONSENT_HASH_KEY,
          env.SELLER_INDEX_KEY,
          env.UNSUBSCRIBE_TOKEN_KEY,
          env.UNSUBSCRIBE_TOKEN_KEY_PREVIOUS
        ].some(
          other =>
            other !== undefined && other.toLowerCase() === env.METRICS_BEARER_TOKEN?.toLowerCase()
        ))
    ) {
      ctx.issues.push({
        code: 'custom',
        message:
          'METRICS_BEARER_TOKEN must be a value of its own: not a key that signs, hashes or encrypts anything else (JWT_SECRET, CREDENTIALS_ENCRYPTION_KEY and its previous, CONSENT_HASH_KEY, UNSUBSCRIBE_TOKEN_KEY and its previous), not the placeholder',
        path: ['METRICS_BEARER_TOKEN'],
        // Never the value: it is a secret, and an issue travels in error objects and ends in logs
        input: undefined
      })
    }
    if (env.JWT_SECRET.toLowerCase() === env.CREDENTIALS_ENCRYPTION_KEY.toLowerCase()) {
      // One secret that signs sessions and also encrypts credentials: a leak of either opens both
      ctx.issues.push({
        code: 'custom',
        message: 'JWT_SECRET must not be the same value as CREDENTIALS_ENCRYPTION_KEY',
        path: ['JWT_SECRET'],
        // Never the value: it is a secret, and an issue travels in error objects and ends in logs
        input: undefined
      })
    }
    if (PLACEHOLDER_ENCRYPTION_KEY.test(env.CREDENTIALS_ENCRYPTION_KEY)) {
      ctx.issues.push({
        code: 'custom',
        message: 'CREDENTIALS_ENCRYPTION_KEY is the .env.example placeholder',
        path: ['CREDENTIALS_ENCRYPTION_KEY'],
        input: env.CREDENTIALS_ENCRYPTION_KEY
      })
    }
  })

// TRUST_PROXY_HOPS is optional in the schema (a deployed environment must set it, and the check
// needs to know whether it was); the laptop default is applied here, after the checks
export type Env = Omit<z.infer<typeof envSchema>, 'TRUST_PROXY_HOPS'> & { TRUST_PROXY_HOPS: number }

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source)
  if (!result.success) {
    throw new Error(`Invalid environment variables:\n${z.prettifyError(result.error)}`)
  }
  return { ...result.data, TRUST_PROXY_HOPS: result.data.TRUST_PROXY_HOPS ?? 0 }
}
