import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common'
import type { Counter } from '@prometheus-io/client'
import * as Sentry from '@sentry/nestjs'
import type { Response } from 'express'
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino'

import { InfraRoutes } from '@platform/core/api'
import { RETRY_AFTER_METADATA_KEY } from '@platform/core/auth'
import { scrubUrl } from '@platform/core/domain'
import {
  ApiLockTimeout,
  type ErrorCode,
  ErrorCodes,
  type ErrorResponse,
  HttpCacheDirectives,
  HttpHeaders,
  HttpStatusCodes,
  isDatabaseUnreachableError,
  isPoolerSaturatedError,
  isLockTimeoutError,
  isPoolConnectTimeoutError,
  isRedisUnavailableError,
  isStorageUnavailableError,
  isTransactionWaitError,
  PlatformException,
  REDIS_RETRY_AFTER_SECONDS,
  STORAGE_RETRY_AFTER_SECONDS
} from '@platform/core/errors'
import type { AuthenticatedRequest } from '@platform/core/logger'
import { MetricNames } from '@platform/core/metrics'
import { InjectMetric } from '@platform/core/metrics-module'

import { BodyParserErrorTypes } from './body-parser-error-types'

const GENERIC_MESSAGE = 'An unexpected error occurred'
const RATE_LIMIT_MESSAGE = 'Too many requests'
const DEPENDENCY_UNAVAILABLE_MESSAGE =
  'The service is not available right now, try again in a moment'
const DATABASE_BUSY_MESSAGE = 'The service is busy, try again in a moment'
// Nest writes the class in front of the message of some errors ("ThrottlerException: Too Many
// Requests"): a name of ours that the client has no use for
const CLASS_NAME_PREFIX = /^[A-Za-z]+Exception:\s*/
// The statuses for which Retry-After means "come back in this many seconds"
const RETRY_AFTER_STATUSES: ReadonlySet<number> = new Set([
  HttpStatusCodes.TOO_MANY_REQUESTS,
  HttpStatusCodes.SERVICE_UNAVAILABLE
])
const INFRA_PATHS: ReadonlySet<string> = new Set([
  InfraRoutes.healthLive,
  InfraRoutes.healthReady,
  InfraRoutes.metrics
])

// The code of an error Nest raises itself (routing, pipes, throttler, body parser). Business errors
// are PlatformException and carry their own code.
const CODE_BY_STATUS: Readonly<Record<number, ErrorCode>> = {
  [HttpStatusCodes.UNAUTHORIZED]: ErrorCodes.AUTH_UNAUTHORIZED,
  [HttpStatusCodes.FORBIDDEN]: ErrorCodes.PERMISSION_DENIED,
  [HttpStatusCodes.NOT_FOUND]: ErrorCodes.RESOURCE_NOT_FOUND,
  [HttpStatusCodes.PAYLOAD_TOO_LARGE]: ErrorCodes.PAYLOAD_TOO_LARGE,
  [HttpStatusCodes.TOO_MANY_REQUESTS]: ErrorCodes.RATE_LIMIT_EXCEEDED
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The status of each check of a failing probe, from the body Terminus raised: { database: 'down' }.
// Only the status travels. The message of a failed check names hosts and ports of the platform, and
// the probes answer on the public port of the service.
export function checksOf(response: unknown): Record<string, string> {
  if (!isRecord(response) || !isRecord(response['details'])) return {}
  return Object.fromEntries(
    Object.entries(response['details']).map(([name, check]) => [
      name,
      isRecord(check) && typeof check['status'] === 'string' ? check['status'] : 'unknown'
    ])
  )
}

// What the body parser (Express) raises when it refuses a body: an http-errors object (an Error with a
// 4xx `status` and `expose: true`), not a Nest exception. Read by shape. Its `type` names the refusal
// (too large, not JSON, an encoding or charset we do not read, an aborted upload). It never reaches the
// log whole: the error of a parse failure carries the body that was sent.
export interface BodyParserRefusal {
  status: number
  type: string
}

// The families of `type` the body parser (body-parser and raw-body) gives its errors: entity.too.large,
// entity.parse.failed, entity.verify.failed, encoding.unsupported, charset.unsupported,
// request.aborted, request.size.invalid, stream.encoding.set. Another http-errors object is not ours.
const PARSER_TYPE_FAMILIES = ['entity.', 'encoding.', 'charset.', 'request.', 'stream.'] as const

const CLIENT_ERROR_FLOOR = 400
const SERVER_ERROR_FLOOR = 500

// A compressed body that cannot be inflated reaches us as the raw error of the decompressor (Z_DATA_ERROR and Z_BUF_ERROR of zlib,
// the ERR_* codes of brotli, the ZSTD_error_* ones of zstd) that body-parser marks with a 400 and `expose`, with no `type`. A decompressor
// error is told by what none of the others has: a string `code` and a numeric `errno` on an Error that carries a 400 for the client. A
// system error (ENOENT, ECONNRESET) has an errno too, but never the 400 and the `expose` of the parser.
function isCorruptEncoding(exception: Record<string, unknown>): boolean {
  const { status, type, expose, code, errno } = exception
  return (
    status === HttpStatusCodes.BAD_REQUEST &&
    expose === true &&
    type === undefined &&
    typeof code === 'string' &&
    typeof errno === 'number'
  )
}

export function bodyParserRefusal(exception: unknown): BodyParserRefusal | undefined {
  if (!(exception instanceof Error) || !isRecord(exception)) return undefined
  const { status, type, expose } = exception
  if (isCorruptEncoding(exception)) {
    return { status: HttpStatusCodes.BAD_REQUEST, type: BodyParserErrorTypes.CORRUPT_ENCODING }
  }
  if (typeof type !== 'string' || typeof status !== 'number' || expose !== true) return undefined
  if (!PARSER_TYPE_FAMILIES.some(family => type.startsWith(family))) return undefined
  if (status < CLIENT_ERROR_FLOOR || status >= SERVER_ERROR_FLOOR) return undefined
  return { status, type }
}

// What a client is told for an error Nest raised: the message without the name of a class, and for a
// rate limit a message of ours
export function publicMessage(status: number, message: string): string {
  if (status === HttpStatusCodes.TOO_MANY_REQUESTS) return RATE_LIMIT_MESSAGE
  return message.replace(CLASS_NAME_PREFIX, '')
}

export function codeForHttpStatus(status: number): ErrorCode {
  const known = CODE_BY_STATUS[status]
  if (known !== undefined) return known
  return status >= 500 ? ErrorCodes.INTERNAL_ERROR : ErrorCodes.VALIDATION_FAILED
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(
    @InjectPinoLogger(GlobalExceptionFilter.name) private readonly logger: PinoLogger,
    @InjectMetric(MetricNames.TENANT_VIOLATIONS) private readonly tenantViolations: Counter<string>
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp()
    const request = context.getRequest<AuthenticatedRequest>()
    const response = context.getResponse<Response>()
    const correlationId = request.correlationId

    // The response already started (a download that fails halfway): there is no contract left to
    // send, only the error to log and the connection to close
    if (response.headersSent) {
      this.logger.error({ err: exception }, 'error after the response started')
      response.end()
      return
    }

    // Known business errors: a warning, never reported to Sentry
    if (exception instanceof PlatformException) {
      if (exception.code === ErrorCodes.TENANT_ACCESS_DENIED) {
        this.tenantViolations.inc({ resource: this.routeOf(request) })
      }
      this.logger.warn({ code: exception.code, metadata: exception.metadata }, exception.message)
      this.send(response, exception.statusCode, {
        error: {
          code: exception.code,
          message: exception.message,
          metadata: exception.metadata ?? {}
        },
        correlationId
      })
      return
    }

    // A body the parser refused: the client's fault, answered with the status the parser chose and the
    // code of that status. Only the kind of refusal is logged, never the error (it can hold the
    // body), and the path only scrubbed (public routes carry tokens in it).
    const refusal = bodyParserRefusal(exception)
    if (refusal !== undefined) {
      this.logger.warn(
        { type: refusal.type, status: refusal.status, path: scrubUrl(request.path) },
        'request body refused by the parser'
      )
      this.send(response, refusal.status, {
        error: {
          code: codeForHttpStatus(refusal.status),
          message: 'request body refused',
          metadata: {}
        },
        correlationId
      })
      return
    }

    // Nest's own HTTP exceptions map to the same contract. A 5xx is a failure of ours: it is
    // reported and its message is not shown. The probes are the exception: they answer 503 when a
    // dependency is down, and that is their job, not an incident to page about.
    if (exception instanceof HttpException) {
      const status = exception.getStatus()
      const probe = INFRA_PATHS.has(request.path)
      const serverFailure = status >= 500 && !probe
      if (serverFailure) this.report(exception, request)
      this.send(response, status, {
        error: {
          code: codeForHttpStatus(status),
          message: serverFailure ? GENERIC_MESSAGE : publicMessage(status, exception.message),
          // A failing probe says which of its checks failed, so that whoever reads it knows where to look
          metadata: probe ? { checks: checksOf(exception.getResponse()) } : {}
        },
        correlationId
      })
      return
    }

    // The database gave up waiting for a lock, or a transaction waited too long for a connection (a burst of writes on one lock of the
    // books): the caller is asked to come back, and it is a warning, not a page (a blocked table is the symptom of something else,
    // which has its own alert)
    if (isLockTimeoutError(exception) || isTransactionWaitError(exception)) {
      this.logger.warn(
        { route: this.routeOf(request) },
        'a request gave up waiting for a database lock'
      )
      this.send(response, HttpStatusCodes.SERVICE_UNAVAILABLE, {
        error: {
          code: ErrorCodes.DATABASE_BUSY,
          message: DATABASE_BUSY_MESSAGE,
          metadata: { [RETRY_AFTER_METADATA_KEY]: ApiLockTimeout.RETRY_AFTER_SECONDS }
        },
        correlationId
      })
      return
    }

    // The pool had no connection free in time (ApiPoolConnectTimeout), or the pooler behind it had none to give: a route that reads outside a tenant transaction (the public ones)
    // gets the same busy answer as one that waits inside it, instead of a request that hangs. Nothing was run, so the caller can come back
    if (isPoolConnectTimeoutError(exception) || isPoolerSaturatedError(exception)) {
      this.logger.warn(
        { route: this.routeOf(request) },
        'a request gave up waiting for a database connection'
      )
      this.send(response, HttpStatusCodes.SERVICE_UNAVAILABLE, {
        error: {
          code: ErrorCodes.DATABASE_BUSY,
          message: DATABASE_BUSY_MESSAGE,
          metadata: { [RETRY_AFTER_METADATA_KEY]: ApiLockTimeout.RETRY_AFTER_SECONDS }
        },
        correlationId
      })
      return
    }

    // The database does not take the connection (too many connections for the role, starting up, refused): the caller is asked to
    // come back, as for Redis. A warning, not a page: /health/ready and the alert on the database already say it
    if (isDatabaseUnreachableError(exception)) {
      this.logger.warn({ route: this.routeOf(request) }, 'a request could not reach the database')
      this.send(response, HttpStatusCodes.SERVICE_UNAVAILABLE, {
        error: {
          code: ErrorCodes.DEPENDENCY_UNAVAILABLE,
          message: DEPENDENCY_UNAVAILABLE_MESSAGE,
          metadata: { [RETRY_AFTER_METADATA_KEY]: REDIS_RETRY_AFTER_SECONDS }
        },
        correlationId
      })
      return
    }

    // Redis could not be reached (it is down, or stuck past the half second a command is given): the caller is asked to come
    // back, as for a lock. A warning, not a page: the health probe and the alert on Redis already say it, and a 500 per
    // request would bury them. Nothing of the error is shown, and what it says does not depend on who asked (a data request for
    // an address that exists answers like one that does not).
    if (isRedisUnavailableError(exception)) {
      const { name, code } = exception as { name?: unknown; code?: unknown }
      this.logger.warn(
        { route: this.routeOf(request), errorName: name, errorCode: code },
        'a request could not reach Redis'
      )
      this.send(response, HttpStatusCodes.SERVICE_UNAVAILABLE, {
        error: {
          code: ErrorCodes.DEPENDENCY_UNAVAILABLE,
          message: DEPENDENCY_UNAVAILABLE_MESSAGE,
          metadata: { [RETRY_AFTER_METADATA_KEY]: REDIS_RETRY_AFTER_SECONDS }
        },
        correlationId
      })
      return
    }

    // The object storage did not answer in time: as for Redis. The error says nothing of the endpoint, the bucket or the key
    if (isStorageUnavailableError(exception)) {
      this.logger.warn(
        { route: this.routeOf(request), reason: exception.reason },
        'a request could not reach the storage'
      )
      this.send(response, HttpStatusCodes.SERVICE_UNAVAILABLE, {
        error: {
          code: ErrorCodes.DEPENDENCY_UNAVAILABLE,
          message: DEPENDENCY_UNAVAILABLE_MESSAGE,
          metadata: { [RETRY_AFTER_METADATA_KEY]: STORAGE_RETRY_AFTER_SECONDS }
        },
        correlationId
      })
      return
    }

    // Unexpected: the full report. The client only ever sees the generic message.
    this.report(exception, request)
    this.send(response, HttpStatusCodes.INTERNAL_SERVER_ERROR, {
      error: { code: ErrorCodes.INTERNAL_ERROR, message: GENERIC_MESSAGE, metadata: {} },
      correlationId
    })
  }

  private report(exception: unknown, request: AuthenticatedRequest): void {
    Sentry.withScope(scope => {
      scope.setContext('request', {
        url: scrubUrl(request.url),
        method: request.method,
        correlationId: request.correlationId
      })
      scope.setUser({ id: request.user?.id })
      scope.setTag('store_id', request.store?.id ?? 'none')
      Sentry.captureException(exception)
    })
    this.logger.error({ err: exception }, 'request failed with a server error')
  }

  private routeOf(request: AuthenticatedRequest): string {
    return (request.route as { path?: string } | undefined)?.path ?? 'unknown'
  }

  // The body is the contract; when it says how long to wait, the header says it too, for the clients
  // (and proxies) that read headers and not bodies. Only where the header means that (a 429 or a 503,
  // RFC 9110), in whole seconds, at least one and a number a client can read.
  private send(response: Response, status: number, body: ErrorResponse): void {
    const wait = body.error.metadata?.[RETRY_AFTER_METADATA_KEY]
    if (RETRY_AFTER_STATUSES.has(status) && typeof wait === 'number' && wait > 0) {
      const seconds = Math.ceil(wait)
      if (Number.isSafeInteger(seconds)) {
        response.setHeader(HttpHeaders.RETRY_AFTER, String(seconds))
      }
    }
    // An error answer is never kept (it can say that a document of money exists or not, and for whom). @NoStore is a Nest @Header, applied
    // when the handler answers and not when it throws, so the filter writes it for every error answer
    response.setHeader(HttpHeaders.CACHE_CONTROL, HttpCacheDirectives.NO_STORE)
    response.status(status).json(body)
  }
}
