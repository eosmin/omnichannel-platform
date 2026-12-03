import { Inject, Injectable, type OnModuleDestroy, Optional } from '@nestjs/common'
import type { Counter } from '@prometheus-io/client'
import { PinoLogger } from 'nestjs-pino'

import type { AuditActionType } from '@platform/core/audit'
import { inSavepoint, PrismaService } from '@platform/core/database'
import { MetricNames } from '@platform/core/metrics'
import { getMetricToken } from '@platform/core/metrics-module'

// Who did it. A worker, a webhook or the seed has no user. (Staff do not exist in the MVP.)
export type AuditActor = { userId: string } | { system: true }

export interface AuditEntry {
  action: AuditActionType
  actor: AuditActor
  storeId?: string
  organizationId?: string // Org-level actions with no single store
  resourceType?: string
  resourceId?: string
  metadata?: Record<string, unknown>
  ipAddress?: string
  userAgent?: string
}

// What the columns hold. A caller controls some of these values (a header, a path parameter), so
// none of them may grow the row without bound.
const MAX_USER_AGENT = 255
const MAX_IP_ADDRESS = 45 // The longest textual IPv6 address
const MAX_RESOURCE_TYPE = 64
const MAX_RESOURCE_ID = 255
const MAX_METADATA_BYTES = 8192
// Writes wait in memory until they finish. A database that stops answering must not take the
// process down with them: past this many, entries are refused, counted and logged.
const MAX_PENDING = 1000
// Writes that hold a connection of their own at once (see write)
const MAX_DETACHED_WRITES = 4

export const AUDIT_FAILURE_REASONS = {
  WRITE_FAILED: 'write_failed',
  QUEUE_FULL: 'queue_full'
} as const

function cut(value: string | undefined, max: number): string | undefined {
  return value === undefined ? undefined : value.slice(0, max)
}

// The errors with which `logInTransaction` refused to record, kept apart from the errors themselves
const refusedRecords = new WeakSet<object>()

// True for the error a `logInTransaction` threw: a job that stops after several records in a row that cannot be written asks with this
export function isAuditRecordRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedRecords.has(error)
}

// The audit log is the trail of who did what. A write never blocks the request and never throws at
// the caller (an action that was done must not fail because its record could not be written), but it
// is never silently lost either: a failure is logged and counted.
@Injectable()
export class AuditService implements OnModuleDestroy {
  private readonly pending = new Set<Promise<void>>()
  private detached = 0
  private failed = 0
  private readonly waiting: Array<() => void> = []

  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: PinoLogger,
    @Optional()
    @Inject(getMetricToken(MetricNames.AUDIT_WRITE_FAILURES))
    private readonly failures?: Counter<string>
  ) {
    this.logger.setContext(AuditService.name)
  }

  log(entry: AuditEntry): void {
    // Read here, before any await: the transaction of the request is the one that is open NOW. An entry of the request goes in it,
    // but not at once: it is queued to run when the handler is done and before the COMMIT, on a savepoint of its own. Started at once
    // it raced the commit of the request ("Transaction already closed", the entry lost) and a failed insert would have aborted the
    // transaction under the rest of the request.
    if (this.inRequestTransaction(entry)) {
      const row = toRow(entry)
      const queued = this.prisma.beforeCommit(this.prisma.client, async tx => {
        try {
          await inSavepoint(() => tx.auditLog.createMany({ data: [row] }), tx)
        } catch (error) {
          this.fail(AUDIT_FAILURE_REASONS.WRITE_FAILED, entry.action, error)
        }
      })
      if (queued) return
      // The request transaction is past its last drain (or already finished): a late entry cannot join it. Written on a transaction
      // of its own, but only once the request has committed: before that it could not see rows the request created (a user the entry
      // points to) and it could record an action whose commit then fails. A rolled back request drops it, like the queued entries.
      this.prisma.afterCommit(this.prisma.client, () => this.writeDetached(entry))
      return
    }
    this.writeDetached(entry)
  }

  // For an action that must never exist without its record (an irreversible one run by a job): the row is written NOW on the open
  // transaction, so the two commit together or not at all, even if the process is killed. Unlike `log` it THROWS, which rolls the
  // action back. It refuses to run outside a transaction, where the row would commit on its own.
  async logInTransaction(entry: AuditEntry): Promise<void> {
    if (this.prisma.currentTenantContext() === undefined) {
      throw new Error('an audit entry of a transaction needs an open transaction')
    }
    try {
      await this.prisma.client.auditLog.createMany({ data: [toRow(entry)] })
    } catch (error) {
      this.fail(AUDIT_FAILURE_REASONS.WRITE_FAILED, entry.action, error)
      if (typeof error === 'object' && error !== null) refusedRecords.add(error)
      throw error
    }
  }

  // ONLY for the entry of a request that is going to FAIL (a 403, a refused key): written on a transaction of its own, outside the one
  // of the request, so the rollback that follows the refusal does not take the record with it. Never for a success: what a request
  // does goes through `log`, which commits or rolls back with it, so that a reverted action is never audited. Same row (`toRow`), the
  // same bounded queue (MAX_PENDING) and the same wait at shutdown as every detached write.
  logRefused(entry: AuditEntry): void {
    this.writeDetached(entry)
  }

  private writeDetached(entry: AuditEntry): void {
    if (this.pending.size >= MAX_PENDING) {
      this.fail(AUDIT_FAILURE_REASONS.QUEUE_FULL, entry.action)
      return
    }
    const write: Promise<void> = this.write(entry)
      .catch((error: unknown) => {
        this.fail(AUDIT_FAILURE_REASONS.WRITE_FAILED, entry.action, error)
      })
      .finally(() => this.pending.delete(write))
    this.pending.add(write)
  }

  // Entries this process could not write. A command has no metrics to be scraped: it reads this to say what it lost
  get failedWrites(): number {
    return this.failed
  }

  // Waits for the writes in flight. A caller that logs many entries outside a request (a command) waits between them, so that the
  // queue never reaches MAX_PENDING, past which an entry is refused
  async drain(): Promise<void> {
    await Promise.allSettled(this.pending)
  }

  // A shutdown waits for the writes in flight (graceful stop of the process)
  async onModuleDestroy(): Promise<void> {
    await this.drain()
  }

  // Inside the tenant transaction of a request whose context already holds the store of the entry (or an entry with no store)
  private inRequestTransaction(entry: AuditEntry): boolean {
    const current = this.prisma.currentTenantContext()
    return (
      current !== undefined &&
      (entry.storeId === undefined || current.storeIds.includes(entry.storeId))
    )
  }

  // An entry that is not part of a request transaction: a guard, a public route, a store the request is not in
  private async write(entry: AuditEntry): Promise<void> {
    // Everything else (a guard, a public route, a request that audits a store it is not in) runs in a tenant transaction of its
    // own, outside any request transaction, with the store of the entry as its whole context: the policy of audit_logs lets a
    // row in with no store or with a store of the context, so the trail of a login, of a refused key or of a request for a store
    // the person does not belong to is never refused. Without RETURNING (createMany): a returned row would also have to pass the
    // SELECT policy. At most MAX_DETACHED_WRITES at a time: a burst of denials must not take the pool from the requests.
    await this.acquire()
    try {
      await this.prisma.detachedTenantTransaction(
        { storeIds: entry.storeId === undefined ? [] : [entry.storeId], organizationIds: [] },
        async () => {
          await this.prisma.client.auditLog.createMany({ data: [toRow(entry)] })
        }
      )
    } finally {
      this.release()
    }
  }

  private async acquire(): Promise<void> {
    if (this.detached < MAX_DETACHED_WRITES) {
      this.detached += 1
      return
    }
    await new Promise<void>(resolve => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    // The slot passes to the next writer in line; with none waiting it is free
    if (next === undefined) this.detached -= 1
    else next()
  }

  private fail(reason: string, action: AuditActionType, error?: unknown): void {
    this.failed += 1
    this.failures?.inc({ reason })
    this.logger.error(
      { action, reason, err: error instanceof Error ? error.message : undefined },
      'an audit entry could not be written'
    )
  }
}

export function toRow(entry: AuditEntry): {
  action: string
  userId: string | null
  storeId: string | null
  organizationId: string | null
  resourceType: string | null
  resourceId: string | null
  metadata: object | undefined
  ipAddress: string | null
  userAgent: string | null
} {
  return {
    action: entry.action,
    userId: 'userId' in entry.actor ? entry.actor.userId : null,
    storeId: entry.storeId ?? null,
    organizationId: entry.organizationId ?? null,
    resourceType: cut(entry.resourceType, MAX_RESOURCE_TYPE) ?? null,
    resourceId: cut(entry.resourceId, MAX_RESOURCE_ID) ?? null,
    metadata: boundedMetadata(entry.metadata),
    ipAddress: cut(entry.ipAddress, MAX_IP_ADDRESS) ?? null,
    userAgent: cut(entry.userAgent, MAX_USER_AGENT) ?? null
  }
}

// JSON that fits. What does not (too big, a cycle, a BigInt) is replaced by a note that says so,
// so the entry is still written.
function boundedMetadata(metadata: Record<string, unknown> | undefined): object | undefined {
  if (metadata === undefined) return undefined
  let json: string
  try {
    json = JSON.stringify(metadata)
  } catch {
    return { unserializable: true }
  }
  if (Buffer.byteLength(json) > MAX_METADATA_BYTES) {
    return { truncated: true, bytes: Buffer.byteLength(json) }
  }
  return JSON.parse(json) as object // The text was just produced by JSON.stringify
}
