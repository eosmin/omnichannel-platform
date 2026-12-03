import { randomUUID } from 'node:crypto'

import { InjectQueue } from '@nestjs/bullmq'
import { Injectable } from '@nestjs/common'
import type { Queue } from 'bullmq'
import { PinoLogger } from 'nestjs-pino'

import {
  CredentialCipher,
  fiscalDocumentPayloadAad,
  fiscalDocumentVoidEventAad
} from '@platform/core/crypto'
import {
  DatabaseNull,
  inSavepoint,
  isUniqueViolation,
  JobContext,
  PrismaService
} from '@platform/core/database'
import {
  FiscalConflictReasons,
  FiscalDocumentStatus,
  FiscalEvidenceContentTypes,
  FiscalEvidenceKind,
  FiscalLimits,
  MediaStatus,
  SealedValueKind
} from '@platform/core/domain'
import { errorName, resourceConflict } from '@platform/core/errors'
import { JobNames, QueueNames, scanFileJobOptions, type ScanFileJob } from '@platform/core/queues'
import { MediaPurpose, sanitizeFilename, StorageKeys } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { FiscalProviderRegistry } from './fiscal-provider.registry'
import { RepresentationTooLargeError, renderRepresentationPdf } from './fiscal-representation-pdf'
import { record, toJson } from './json'
import { openSealed, rethrowUnlessUnreadable } from './sealed-open'

// What a kind of evidence is made from and in which states of the document it exists: the document as it was built and what the
// authority answered to its acceptance exist once the document is accepted (and stay when it is voided), the answer to the invalidation
// only once it is voided.
const KIND_STATES: Record<FiscalEvidenceKind, readonly FiscalDocumentStatus[]> = {
  [FiscalEvidenceKind.DOCUMENT]: [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED],
  [FiscalEvidenceKind.RESPONSE]: [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED],
  [FiscalEvidenceKind.VOID_RESPONSE]: [FiscalDocumentStatus.VOIDED],
  // What the receiver is given, made from the document as the authority accepted it (it stays when the document is voided: the receiver
  // keeps what they were given, and the invalidation is its own event)
  [FiscalEvidenceKind.DTE_FILE]: [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED],
  [FiscalEvidenceKind.REPRESENTATION]: [FiscalDocumentStatus.ACCEPTED, FiscalDocumentStatus.VOIDED],
  // What the receiver is owed for the invalidation: made from the event the issuer signed, which exists only once the document is voided
  [FiscalEvidenceKind.VOID_DTE_FILE]: [FiscalDocumentStatus.VOIDED],
  [FiscalEvidenceKind.VOID_REPRESENTATION]: [FiscalDocumentStatus.VOIDED]
}

// The columns of a document a file of evidence is made from
interface EvidenceRow {
  readonly id: string
  // The organization is part of what the sealed columns are bound to (Step 7.3-S18)
  readonly organizationId: string
  readonly documentType: string
  readonly providerId: string
  readonly externalNumber: string | null
  readonly providerData: unknown
  readonly builtPayloadEncrypted: Uint8Array | null
  readonly response: unknown
  readonly voidReason: string | null
  readonly voidedAt: Date | null
  readonly voidResponse: unknown
  readonly voidEventEncrypted: Uint8Array | null
  readonly issuedAt: Date | null
  readonly createdAt: Date
  readonly sequenceNumber: number
}

// The files the receiver is given are made while the document is accepted (the receiver got them then). A document that is voided keeps the
// ones it has, but one never made is not made now: it would show the original with no sign that it was invalidated, and the receiver
// could take it for a valid one. The invalidation is its own event, with its own representation.
const MADE_WHILE_ACCEPTED: readonly FiscalEvidenceKind[] = [
  FiscalEvidenceKind.DTE_FILE,
  FiscalEvidenceKind.REPRESENTATION
]

// What a kind of evidence is as a file: its bytes and the name it is downloaded with
interface MadeFile {
  readonly bytes: Buffer
  readonly filename: string
}

// The evidence of a fiscal document as files of `Media` (TDD_18 §8.3, Step 4B.7b-2): the file is made from the row of the document (which is
// immutable once accepted, so its content is always the same; how a type is drawn may change between versions), put in the bucket, written down once per kind (the database says it) and scanned
// like any file before anybody is given a link. The files hold the receiver's data: they are served by a signed link to whoever reads the
// fiscal documents, in the store of the document, and are never deleted (the database says that too).
// Keeping evidence never decides the document: the authority has answered already, and a file that cannot be made now is made the next
// time somebody asks for it (`keep` is safe to repeat), with the sealed copy in the row as the source.
@Injectable()
export class FiscalEvidenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cipher: CredentialCipher,
    private readonly storage: StorageService,
    @InjectQueue(QueueNames.HEAVY_PROCESSING) private readonly heavyQueue: Queue<ScanFileJob>,
    private readonly logger: PinoLogger,
    private readonly jobContext: JobContext,
    private readonly registry: FiscalProviderRegistry
  ) {
    this.logger.setContext(FiscalEvidenceService.name)
  }

  // Each read or write of the database is one short unit in a context of the organization (a request joins its own): the object store and
  // the queue are reached between two units, never inside one
  private unit<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.jobContext.inOrganizationOrRequest(organizationId, work, {
      maxWait: FiscalLimits.CONTEXT_MAX_WAIT_MS,
      timeout: FiscalLimits.CONTEXT_TIMEOUT_MS
    })
  }

  // After the document was accepted or voided: every kind the document has. A failure of one never stops the others and never reaches
  // the caller (the decision is made; the evidence is made again when it is asked for).
  async keepAll(organizationId: string, documentId: string): Promise<void> {
    for (const kind of Object.values(FiscalEvidenceKind)) {
      try {
        await this.keep(organizationId, documentId, kind)
      } catch (error) {
        this.logger.error(
          { documentId, kind, err: errorName(error) },
          'the evidence of a fiscal document could not be kept'
        )
      }
    }
  }

  // The file of one kind of evidence of a document of the organization, made when it does not exist yet. Null when the document has no
  // such evidence (it is not in a state that has it, or it is a document of another organization).
  async keep(
    organizationId: string,
    documentId: string,
    kind: FiscalEvidenceKind
  ): Promise<{ mediaId: string } | null> {
    // The cheap read first: the document row (with its sealed payload) is read only when a file has to be made or made again
    const owned = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findFirst({
        where: { id: documentId, organizationId },
        select: { id: true, status: true, storeId: true }
      })
    )
    if (owned === null || !KIND_STATES[kind].includes(owned.status as FiscalDocumentStatus)) {
      return null
    }
    const existing = await this.unit(organizationId, () =>
      this.prisma.client.media.findFirst({
        where: { fiscalDocumentId: owned.id, fiscalEvidenceKind: kind },
        select: { id: true, key: true, status: true }
      })
    )
    if (
      existing === null &&
      owned.status !== String(FiscalDocumentStatus.ACCEPTED) &&
      MADE_WHILE_ACCEPTED.includes(kind)
    ) {
      return null
    }
    if (existing?.status === String(MediaStatus.CLEAN)) return { mediaId: existing.id }
    if (existing !== null)
      return this.repair(organizationId, documentId, kind, existing, owned.storeId)
    return this.make(organizationId, documentId, kind)
  }

  // A file written down that is not served yet. Pending: its object may be missing (a failed put) and its scan may never have been queued,
  // so both are made sure of. Infected or unscannable: the pipeline deleted the object of the verdict, and the evidence must exist, so the
  // same object is written again from the row and scanned again. The row keeps its key (the database says it), so nothing else moves.
  private async repair(
    organizationId: string,
    documentId: string,
    kind: FiscalEvidenceKind,
    row: { id: string; key: string; status: string },
    storeId: string
  ): Promise<{ mediaId: string } | null> {
    // A file the scan found infected is not written again: it is the platform's own JSON, so a virus in it is a fault to look into, and
    // rewriting it on every request would make a scan for each one
    if (row.status === String(MediaStatus.INFECTED)) return { mediaId: row.id }
    const unscannable = row.status === String(MediaStatus.UNSCANNABLE)
    if (unscannable || (await this.storage.head(row.key)) === null) {
      const made = await this.bytesOf(organizationId, documentId, kind)
      // Nothing to write (the sealed copy cannot be opened, or it is larger than what is kept as a file): there is no evidence to serve
      if (made === null) return null
      // The drawing of a type can have changed since the row was written, so its size is written again. Before the object: if the put
      // then fails the object is still missing and the next request does both again; the other way round the old size would stay
      await this.unit(organizationId, () =>
        this.prisma.client.media.updateMany({
          where: { id: row.id, storeId },
          data: { fileSize: made.bytes.byteLength }
        })
      )
      await this.storage.put(row.key, made.bytes, FiscalEvidenceContentTypes[kind])
      if (unscannable) {
        await this.unit(organizationId, () =>
          this.prisma.client.media.updateMany({
            where: { id: row.id, storeId, status: row.status },
            data: { status: MediaStatus.PENDING, scannedAt: null, scanResult: DatabaseNull }
          })
        )
      }
    }
    await this.queueScan(storeId, row.id)
    return { mediaId: row.id }
  }

  private async make(
    organizationId: string,
    documentId: string,
    kind: FiscalEvidenceKind
  ): Promise<{ mediaId: string } | null> {
    const doc = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findFirst({
        where: { id: documentId, organizationId },
        select: { id: true, storeId: true, sequenceNumber: true }
      })
    )
    if (doc === null) return null
    const made = await this.bytesOf(organizationId, documentId, kind)
    if (made === null) return null
    // The name comes from the provider: only a plain file name goes into the key and the row
    const { bytes } = made
    const filename = sanitizeFilename(made.filename)
    const mediaId = randomUUID()
    const key = StorageKeys.fiscalEvidence(doc.storeId, doc.id, mediaId, filename)
    await this.storage.put(key, bytes, FiscalEvidenceContentTypes[kind])
    try {
      await inSavepoint(() =>
        this.unit(organizationId, () =>
          this.prisma.client.media.create({
            data: {
              id: mediaId,
              storeId: doc.storeId,
              purpose: MediaPurpose.FISCAL_EVIDENCE,
              fiscalDocumentId: doc.id,
              fiscalEvidenceKind: kind,
              key,
              filename,
              contentType: FiscalEvidenceContentTypes[kind],
              fileSize: bytes.byteLength,
              status: MediaStatus.PENDING
            }
          })
        )
      )
    } catch (error) {
      // The object is not the file of any row: it goes, whatever the reason
      await this.storage.delete(key).catch(() => undefined)
      if (!isUniqueViolation(error)) throw error
      // Another request kept the same evidence first: it is the one
      const winner = await this.unit(organizationId, () =>
        this.prisma.client.media.findFirst({
          where: { fiscalDocumentId: doc.id, fiscalEvidenceKind: kind },
          select: { id: true }
        })
      )
      return winner === null ? null : { mediaId: winner.id }
    }
    await this.queueScan(doc.storeId, mediaId)
    return { mediaId }
  }

  // The file of a kind of evidence, made from the row; null when the document has none (or it is larger than what is kept as a file)
  private async bytesOf(
    organizationId: string,
    documentId: string,
    kind: FiscalEvidenceKind
  ): Promise<MadeFile | null> {
    const doc = await this.unit(organizationId, () =>
      this.prisma.client.fiscalDocument.findFirst({
        where: { id: documentId, organizationId },
        select: {
          id: true,
          organizationId: true,
          sequenceNumber: true,
          documentType: true,
          providerId: true,
          externalNumber: true,
          providerData: true,
          builtPayloadEncrypted: true,
          response: true,
          voidReason: true,
          voidedAt: true,
          voidResponse: true,
          voidEventEncrypted: true,
          issuedAt: true,
          createdAt: true
        }
      })
    )
    if (doc === null) return null
    const made =
      kind === FiscalEvidenceKind.DTE_FILE || kind === FiscalEvidenceKind.REPRESENTATION
        ? await this.deliveryFileOf(kind, doc)
        : kind === FiscalEvidenceKind.VOID_DTE_FILE ||
            kind === FiscalEvidenceKind.VOID_REPRESENTATION
          ? await this.voidFileOf(kind, doc)
          : this.jsonFileOf(kind, doc)
    if (made === null) return null
    if (made.bytes.byteLength > FiscalLimits.EVIDENCE_MAX_BYTES) {
      this.logger.error(
        { documentId, kind, bytes: made.bytes.byteLength },
        'the evidence of a fiscal document is larger than what is kept as a file'
      )
      return null
    }
    return made
  }

  private jsonFileOf(kind: FiscalEvidenceKind, doc: EvidenceRow): MadeFile | null {
    const content = this.contentOf(kind, doc)
    if (content === null) return null
    return {
      bytes: Buffer.from(JSON.stringify(content), 'utf8'),
      filename: `fiscal-${doc.sequenceNumber}-${kind}.json`
    }
  }

  // What the receiver is given: made by the provider of the document from the document as it was kept (so it says the same every time),
  // the picture drawn from that model. A provider without a representation, or a type it does not draw, has none (null).
  private async deliveryFileOf(
    kind: FiscalEvidenceKind,
    doc: EvidenceRow
  ): Promise<MadeFile | null> {
    const payload = this.openedPayload(doc)
    const provider = this.registry.find(doc.providerId)
    if (payload === null || provider?.represent === undefined) return null
    try {
      const representation = provider.represent({
        documentType: doc.documentType,
        externalNumber: doc.externalNumber,
        providerData: doc.providerData === null ? null : record(toJson(doc.providerData)),
        payload: record(toJson(payload))
      })
      if (representation === null) return null
      if (kind === FiscalEvidenceKind.DTE_FILE) {
        if (representation.file === null) return null
        return {
          bytes: Buffer.from(JSON.stringify(representation.file.content), 'utf8'),
          filename: representation.file.filename
        }
      }
      return {
        bytes: await renderRepresentationPdf(representation, doc.issuedAt ?? doc.createdAt),
        filename: `${representation.name}.pdf`
      }
    } catch (error) {
      this.logger.error(
        { documentId: doc.id, kind, err: errorName(error) },
        'the representation of a fiscal document could not be made'
      )
      // A document too large to draw is told to the person who asks (409 with its reason), not hidden behind a "not found": the receiver
      // must be given the file by another way. Any other fault stays a log and a file that is made the next time it is asked for.
      if (error instanceof RepresentationTooLargeError) {
        throw resourceConflict('the representation of this document is too large to be drawn', {
          reason: FiscalConflictReasons.REPRESENTATION_TOO_LARGE
        })
      }
      return null
    }
  }

  // What the receiver is owed for the invalidation: made by the provider from the event the issuer signed (sealed in the row) and the answer
  // of the authority, which holds the seal. A document with no event of ours (the authority already held the invalidation, or it was voided
  // before the event was kept) has none to give, and nothing is invented from the answer: the file of an event is never made incomplete.
  private async voidFileOf(kind: FiscalEvidenceKind, doc: EvidenceRow): Promise<MadeFile | null> {
    // Nothing of the built document is opened: the event and the answer hold all that is drawn, so a payload that cannot be opened never
    // keeps the receiver from what the invalidation owes
    const event = this.openedVoidEvent(doc)
    const provider = this.registry.find(doc.providerId)
    if (event === null || provider?.representVoid === undefined) return null
    try {
      const representation = provider.representVoid({
        documentType: doc.documentType,
        externalNumber: doc.externalNumber,
        providerData: doc.providerData === null ? null : record(toJson(doc.providerData)),
        voidEvent: event,
        voidResponse: doc.voidResponse === null ? null : record(toJson(doc.voidResponse))
      })
      if (representation === null) return null
      if (kind === FiscalEvidenceKind.VOID_DTE_FILE) {
        if (representation.file === null) return null
        return {
          bytes: Buffer.from(JSON.stringify(representation.file.content), 'utf8'),
          filename: representation.file.filename
        }
      }
      return {
        bytes: await renderRepresentationPdf(representation, doc.voidedAt ?? doc.createdAt),
        filename: `${representation.name}.pdf`
      }
    } catch (error) {
      this.logger.error(
        { documentId: doc.id, kind, err: errorName(error) },
        'the representation of the invalidation of a fiscal document could not be made'
      )
      if (error instanceof RepresentationTooLargeError) {
        throw resourceConflict('the representation of this invalidation is too large to be drawn', {
          reason: FiscalConflictReasons.REPRESENTATION_TOO_LARGE
        })
      }
      return null
    }
  }

  // The signed event of the invalidation, opened as the content and the signature it was sealed with; null when the row holds none or it cannot
  // be opened or is not that shape
  private openedVoidEvent(
    doc: EvidenceRow
  ): { content: Record<string, unknown>; signature: string } | null {
    if (doc.voidEventEncrypted === null) return null
    let opened: Record<string, unknown>
    try {
      opened = openSealed(
        this.cipher,
        this.logger,
        doc.voidEventEncrypted,
        SealedValueKind.VOID_EVENT,
        { documentId: doc.id },
        false,
        fiscalDocumentVoidEventAad(doc.organizationId, doc.id)
      )
    } catch (error) {
      rethrowUnlessUnreadable(error)
      return null
    }
    const content = opened['event']
    const signature = opened['signature']
    return typeof content === 'object' &&
      content !== null &&
      !Array.isArray(content) &&
      typeof signature === 'string'
      ? { content: content as Record<string, unknown>, signature }
      : null
  }

  // The built document, opened; null when the sealed copy is missing or cannot be opened
  private openedPayload(doc: EvidenceRow): Record<string, unknown> | null {
    if (doc.builtPayloadEncrypted === null) return null
    let payload: Record<string, unknown>
    try {
      payload = openSealed(
        this.cipher,
        this.logger,
        doc.builtPayloadEncrypted,
        SealedValueKind.BUILT_PAYLOAD,
        { documentId: doc.id },
        false,
        fiscalDocumentPayloadAad(doc.organizationId, doc.id)
      )
    } catch (error) {
      rethrowUnlessUnreadable(error)
      return null
    }
    return payload['unreadable'] === true ? null : payload
  }

  // Scanned like any file: nobody is given a link before it is clean. The job of a file has one id, so asking again never makes two; a
  // finished job keeps its id and would swallow the new one, so it is removed first.
  private async queueScan(storeId: string, mediaId: string): Promise<void> {
    const options = scanFileJobOptions(mediaId)
    const jobId = options.jobId
    // After the REAL commit: the scan reads the row of the file. The failure is swallowed where it happens
    await this.prisma.afterCommitStep(this.prisma.client, async () => {
      try {
        const old = await this.heavyQueue.getJob(jobId)
        if (old !== undefined && ((await old.isCompleted()) || (await old.isFailed()))) {
          await old.remove()
        }
        await this.heavyQueue.add(JobNames.SCAN_FILE, { mediaId, storeId }, options)
      } catch (error) {
        // A queue that blinks leaves a pending file: asked for again, it is queued again (the sweep of Step 4B.8 does it too)
        this.logger.warn(
          { mediaId, err: errorName(error) },
          'the scan of a fiscal evidence file was not queued'
        )
      }
    })
  }

  // The content of a kind, read from the row. The built document is sealed in the row (it holds the receiver): it is opened here and
  // written as the evidence, a file only the people who read the fiscal documents are given a link to. A row whose sealed copy cannot be
  // opened has no document evidence to make (null), never an empty one.
  private contentOf(kind: FiscalEvidenceKind, doc: EvidenceRow): Record<string, unknown> | null {
    if (kind === FiscalEvidenceKind.DOCUMENT) {
      const payload = this.openedPayload(doc)
      if (payload === null) return null
      return {
        sequenceNumber: doc.sequenceNumber,
        documentType: doc.documentType,
        externalNumber: doc.externalNumber,
        issuedAt: doc.issuedAt?.toISOString() ?? null,
        payload: record(toJson(payload))
      }
    }
    if (kind === FiscalEvidenceKind.RESPONSE) {
      return {
        sequenceNumber: doc.sequenceNumber,
        externalNumber: doc.externalNumber,
        providerData: doc.providerData ?? null,
        response: doc.response ?? null
      }
    }
    if (doc.voidedAt === null) return null
    return {
      sequenceNumber: doc.sequenceNumber,
      externalNumber: doc.externalNumber,
      voidedAt: doc.voidedAt.toISOString(),
      voidReason: doc.voidReason,
      response: doc.voidResponse ?? null
    }
  }
}
