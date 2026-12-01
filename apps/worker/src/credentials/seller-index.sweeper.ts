// rls-context: every database access of this run happens inside `unit` (JobContext.inOrganization), one short unit per page and per row
import { Inject, Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import {
  SELLER_INDEX_KEY,
  type SellerIndexKey,
  sellerDocumentHash
} from '@platform/core/compliance'
import {
  CredentialCipher,
  DecryptionError,
  DecryptionFailure,
  excludedSubjectSellerAad,
  failureOf,
  REFUSE_FORMAT_1
} from '@platform/core/crypto'
import { JobContext, PrismaService } from '@platform/core/database'
import {
  SELLER_INDEX_UNREADABLE,
  SellerIndexOutcome,
  SellerIndexSweep
} from '@platform/core/domain'
import { errorName } from '@platform/core/errors'
import { DomainEvents } from '@platform/core/event-bus'
import { Events } from '@platform/core/events'
import { sellerIndexPendingWhere } from '@platform/fiscal/runtime'

import { SellerRetentionEraser } from './seller-retention.eraser'

const MARK_FAILED = 'mark_failed'

// What one run of one organization did. Counts only: never a document, never a hash, never a fragment of one.
export interface SellerIndexReport {
  scanned: number
  indexed: number
  conflicts: number
  // The rows that cannot be indexed, by the code of the failure (a seal that no key opens, a write the database refused)
  failed: Record<string, number>
  // The run reached its cap: the next one goes on from the start (what is done no longer matches the filter)
  truncated: boolean
}

interface Row {
  id: string
  sellerDocumentType: string
  sellerEncrypted: Uint8Array
  sellerDocumentHash: string | null
}

// The nightly making of the blind index of the sellers of the purchases from an excluded subject (Step 7.2). It reads the rows of the organization
// that have no hash or whose hash names another key, opens the sealed seller of each (the key of the credentials, the previous one while a rotation
// is on), makes the hash with the key of the index and swaps it in through `fiscal_index_excluded_subject`, compare-and-swap on the hash it read.
// Idempotent: a row done no longer matches the filter, a second run in parallel loses the swap and counts a conflict. A row that cannot be done is
// counted by code and logged by its id, never by what it holds; the job fails when any was, so the operator hears of it, and a request for a
// seller's data is refused until the index is complete (a partial index would find a person in part and say nothing).
@Injectable()
export class SellerIndexSweeper {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobContext: JobContext,
    private readonly cipher: CredentialCipher,
    private readonly events: DomainEvents,
    private readonly eraser: SellerRetentionEraser,
    @Inject(SELLER_INDEX_KEY) private readonly indexKey: SellerIndexKey,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(SellerIndexSweeper.name)
  }

  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganization(organizationId, work, {
      maxWait: SellerIndexSweep.CONTEXT_MAX_WAIT_MS,
      timeout: SellerIndexSweep.CONTEXT_TIMEOUT_MS
    })
  }

  // How many rows are still to do, by the name of the key and nothing opened
  // (the request for a seller's data of the next PR refuses while it is not 0)
  pending(organizationId: string): Promise<number> {
    return this.unit(organizationId, () =>
      this.prisma.client.excludedSubjectPurchase.count({
        where: sellerIndexPendingWhere(organizationId, this.indexKey.id)
      })
    )
  }

  async run(
    organizationId: string,
    options: { pageSize?: number; maxRows?: number; maxScanned?: number } = {}
  ): Promise<SellerIndexReport> {
    const pageSize = options.pageSize ?? SellerIndexSweep.PAGE_SIZE
    const maxRows = options.maxRows ?? SellerIndexSweep.MAX_ROWS_PER_RUN
    const maxScanned = options.maxScanned ?? SellerIndexSweep.MAX_SCANNED_PER_RUN
    const report: SellerIndexReport = {
      scanned: 0,
      indexed: 0,
      conflicts: 0,
      failed: {},
      truncated: false
    }
    let logged = 0
    let cursor: string | undefined
    for (;;) {
      const page: Row[] = await this.unit(organizationId, () =>
        this.prisma.client.excludedSubjectPurchase.findMany({
          where: {
            ...sellerIndexPendingWhere(organizationId, this.indexKey.id),
            ...(cursor === undefined ? {} : { id: { gt: cursor } })
          },
          select: {
            id: true,
            sellerDocumentType: true,
            sellerEncrypted: true,
            sellerDocumentHash: true
          },
          orderBy: { id: 'asc' },
          take: pageSize
        })
      )
      for (const row of page) {
        // Only the rows made (or lost to a conflict) count against the first cap: rows that cannot be done never starve the healthy ones
        if (report.indexed + report.conflicts >= maxRows || report.scanned >= maxScanned) {
          report.truncated = true
          return report
        }
        report.scanned += 1
        try {
          const outcome = await this.unit(organizationId, () => this.index(organizationId, row))
          if (outcome === SellerIndexOutcome.INDEXED) report.indexed += 1
          else if (outcome === SellerIndexOutcome.CONFLICT) report.conflicts += 1
        } catch (error) {
          // Only a seal that does not open is the row's fault: a lost database, a deleted organization or a missing key stops the job instead of
          // being counted, one row at a time, as damage
          const code = failureCodeOf(error)
          if (code === null) throw error
          report.failed[code] = (report.failed[code] ?? 0) + 1
          // The mark is what lets a person of the organization see the row and decide it (the index stays incomplete until they do)
          // A mark that cannot be written does not hide the failure of the row: it is counted below and logged by code, and the run goes on
          await this.flag(organizationId, row.id, code).catch((flagError: unknown) => {
            report.failed[MARK_FAILED] = (report.failed[MARK_FAILED] ?? 0) + 1
            this.logger.error(
              { organizationId, rowId: row.id, errorName: errorName(flagError) },
              'the mark of an unreadable seller was not written'
            )
          })
          if (logged < SellerIndexSweep.MAX_LOGGED_FAILURES) {
            logged += 1
            // The id of the row and the code: never the seller, the document or the hash
            this.logger.error(
              { organizationId, rowId: row.id, code },
              'the seller of a purchase from an excluded subject was not indexed'
            )
          }
        }
      }
      if (page.length < pageSize) return report
      cursor = page.at(-1)?.id
    }
  }

  // The job of one organization: runs the sweep and fails when a row could not be done, so the queue retries and the log tells the operator
  async reconcile(organizationId: string): Promise<void> {
    // First the erasure of the sellers whose retention ended (DSR-seller PR 3): a failure of it is told at the end, after the index ran, so neither
    // job hides the other
    const erasure = await this.eraser.run(organizationId).then(
      report => {
        if (report.considered > 0)
          this.logger.info(
            { organizationId, ...report },
            'the retention of the sellers was checked'
          )
        return report.failed
      },
      (error: unknown) => {
        this.logger.error(
          { organizationId, errorName: errorName(error) },
          'the erasure of the sellers after their retention was not run'
        )
        return 1
      }
    )
    const report = await this.run(organizationId)
    // A mark that could not be written is the same row failing twice: it is not a second seller
    const failed = Object.entries(report.failed).reduce(
      (sum, [code, n]) => (code === MARK_FAILED ? sum : sum + n),
      0
    )
    if (report.scanned > 0) {
      this.logger.info({ organizationId, ...report }, 'the index of the sellers was checked')
    }
    if (failed > 0) {
      // The alert is a courtesy to the people: its failure must not replace the error that tells the operator which rows failed
      await this.alert(organizationId).catch((alertError: unknown) => {
        this.logger.error(
          { organizationId, errorName: errorName(alertError) },
          'the alert of the unreadable sellers was not raised'
        )
      })
      throw new Error(
        `${failed} sellers were not indexed (see the log by code)${
          erasure > 0 ? `; ${erasure} erasures of sellers failed too` : ''
        }`
      )
    }
    if (erasure > 0) throw new Error(`${erasure} erasures of sellers failed (see the log)`)
  }

  // The row cannot be indexed: a durable mark by the function of the database (the table takes no write from the application)
  private flag(organizationId: string, purchaseId: string, code: string): Promise<void> {
    return this.unit(organizationId, async () => {
      await this.prisma.client
        .$executeRaw`SELECT fiscal_flag_unreadable_seller(${organizationId}, ${purchaseId}, ${code})`
    })
  }

  // ONE alert per organization and UTC day, however many times the job is retried: the claim is in the database. The event carries a count.
  private alert(organizationId: string): Promise<void> {
    return this.unit(organizationId, async () => {
      const claimed = await this.prisma.transaction(async tx => {
        const answer = await tx.$queryRaw<{ n: number }[]>`
          SELECT fiscal_claim_seller_index_alert(${organizationId}, ${this.indexKey.id}) AS n`
        const n = answer[0]?.n ?? 0
        if (n > 0)
          this.events.publish(tx, Events.FISCAL_SELLER_INDEX_UNREADABLE, {
            organizationId,
            count: n
          })
        return n
      })
      if (claimed > 0) {
        this.logger.warn(
          { organizationId, count: claimed },
          'unreadable sellers wait for a decision'
        )
      }
    })
  }

  private async index(organizationId: string, row: Row): Promise<SellerIndexOutcome> {
    const { documentNumber } = this.cipher.openRotating(
      row.sellerEncrypted,
      excludedSubjectSellerAad(organizationId, row.id),
      REFUSE_FORMAT_1
    ).credentials
    if (typeof documentNumber !== 'string') throw new SellerUnreadableError()
    const next = sellerDocumentHash(
      organizationId,
      row.sellerDocumentType,
      documentNumber,
      this.indexKey
    )
    const answer = await this.prisma.client.$queryRaw<{ changed: boolean }[]>`
      SELECT fiscal_index_excluded_subject(${organizationId}, ${row.id}, ${row.sellerDocumentHash}::text, ${next}::text) AS changed`
    return answer[0]?.changed === true ? SellerIndexOutcome.INDEXED : SellerIndexOutcome.CONFLICT
  }
}

// A seal that opens to something that is not a document number
class SellerUnreadableError extends Error {
  constructor() {
    super('the sealed seller holds no document number')
    this.name = 'SellerUnreadableError'
  }
}

// The code of a failure: the one of the cipher for a seal that does not open, ours for the rest (never the message)
function failureCodeOf(error: unknown): string | null {
  if (error instanceof SellerUnreadableError) return SELLER_INDEX_UNREADABLE
  // A key that is not there is the configuration's fault, not the row's: the job stops (a mark would let a person give up sellers that fixing the key
  // would have made readable)
  if (error instanceof DecryptionError) {
    const failure = failureOf(error)
    return failure === DecryptionFailure.KEY_MISSING ? null : failure
  }
  return null
}
