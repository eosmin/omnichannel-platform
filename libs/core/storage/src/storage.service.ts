import type { Readable } from 'node:stream'

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetBucketEncryptionCommand,
  BucketVersioningStatus,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'

import {
  HttpStatusCodes,
  isStorageUnavailableError,
  StorageUnavailableError
} from '@platform/core/errors'
import {
  attachmentDisposition,
  type BucketProtectionReport,
  BucketProtections,
  BucketProtectionStates,
  StorageRequestTimeouts,
  type StorageTimeouts,
  UploadLimits
} from '@platform/core/storage'

import {
  ENCRYPTION_NOT_CONFIGURED,
  S3_CLIENT,
  STORAGE_BUCKET,
  STORAGE_TIMEOUTS,
  UNREACHABLE_CODES
} from './storage.constants'

export interface UploadUrlParams {
  key: string
  contentType: string
  contentLength: number
}

export interface DownloadUrlParams {
  key: string
  // What the browser is told the bytes are. It comes from the Media row, never from the extension of
  // the name: `x.html` declared `image/png` is served as an image or not at all, never as a page.
  contentType: string
  filename: string
  // Only for the re-encoded variants. Anything the uploader sent is always an attachment.
  inline?: boolean
  // Shorter than the default life of a link, for a link that goes to a plugin (never longer: a larger value is cut)
  expiresInSeconds?: number
}

export interface StoredObject {
  contentLength: number
  contentType: string | undefined
  // Identifies the exact bytes: what was checked can be pinned (copy) or compared later
  etag: string | undefined
}

export interface StoredObjectPage {
  objects: { key: string; lastModified: Date }[]
  next: string | undefined
}

// What S3 answers for an object that is not there: 404. A 403 is NOT "missing": it is a credential or
// policy failure, which must surface as a server error and not look like a bad upload. (Without
// s3:ListBucket, S3 answers 403 for a missing key too: the role of the api must hold it, Step 7.5.)
function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
}

// What the handler of the SDK, or its abort, raises when a limit is reached, what the system says when the store can not be reached (its
// message names the host and port, so it goes no further), and what the store answers when it can not do its part (a
// full disk, an error of its own, 5xx; too many requests, 503 or 429). Only a code goes with it: never the message or the body of the
// answer. A refusal (any other 4xx) stays what it is: the client already reduced it (`reduceRefusals`)
function unavailable(error: unknown, signal?: AbortSignal): unknown {
  const { name, code } = error as { name?: string; code?: string }
  const status = statusOf(error)
  if (
    status !== undefined &&
    (status >= HttpStatusCodes.INTERNAL_SERVER_ERROR ||
      status === HttpStatusCodes.TOO_MANY_REQUESTS)
  ) {
    return new StorageUnavailableError(`HTTP${status}`)
  }
  if (code !== undefined && UNREACHABLE_CODES.has(code)) return new StorageUnavailableError(code)
  const timedOut = name === 'TimeoutError' || (signal?.aborted === true && name === 'AbortError')
  return timedOut ? new StorageUnavailableError(code ?? name) : error
}

// A request with a cap on the whole of it, retries included. The timer ends with the answer, so the body of a download is not under it
async function within<T>(
  capMs: number,
  send: (options: { abortSignal: AbortSignal }) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), capMs)
  try {
    return await send({ abortSignal: controller.signal })
  } catch (error) {
    throw unavailable(error, controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

// The bucket, and nothing else: it knows no store, no purpose and no permission. The callers build
// the key with StorageKeys (the one place keys are built) and decide who may ask for it; this class
// only talks to S3. File bytes never go through the api: a client PUTs to a signed URL.
@Injectable()
export class StorageService implements OnApplicationShutdown {
  private readonly logger = new Logger(StorageService.name)

  constructor(
    @Inject(S3_CLIENT) private readonly s3: S3Client,
    @Inject(STORAGE_BUCKET) private readonly bucket: string,
    @Inject(STORAGE_TIMEOUTS)
    private readonly timeouts: StorageTimeouts = StorageRequestTimeouts.DEFAULTS
  ) {}

  // The type and the length are part of the signature: S3 refuses a PUT whose headers differ from
  // the signed ones, so the size limit holds at the edge and not only in a later check.
  uploadUrl(params: UploadUrlParams): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: params.key,
      ContentType: params.contentType,
      ContentLength: params.contentLength
    })
    return getSignedUrl(this.s3, command, {
      expiresIn: UploadLimits.PRESIGNED_URL_TTL_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length'])
    })
  }

  // A short-lived URL on the bucket host. The headers of the answer are fixed by the signature, so a
  // client cannot ask for another type or for the file to be shown inline.
  downloadUrl(params: DownloadUrlParams): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: params.key,
      ResponseContentType: params.contentType,
      ResponseContentDisposition:
        params.inline === true ? 'inline' : attachmentDisposition(params.filename)
    })
    return getSignedUrl(this.s3, command, {
      expiresIn: Math.min(
        params.expiresInSeconds ?? UploadLimits.DOWNLOAD_URL_TTL_SECONDS,
        UploadLimits.DOWNLOAD_URL_TTL_SECONDS
      )
    })
  }

  // The object as a stream, for what is too big to hold (a virus scan). null when it is not there.
  async stream(key: string): Promise<Readable | null> {
    try {
      const object = await within(this.timeouts.operationMs, options =>
        this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), options)
      )
      return (object.Body as Readable | undefined) ?? null
    } catch (error) {
      if (statusOf(error) === HttpStatusCodes.NOT_FOUND) return null
      throw error
    }
  }

  // The whole object, refused above `maxBytes` before any of it is read. null when it is not there.
  async read(key: string, maxBytes: number): Promise<Buffer | null> {
    const head = await this.head(key)
    if (head === null) return null
    if (head.contentLength > maxBytes) throw new Error('the object is bigger than the limit')
    const body = await this.stream(key)
    if (body === null) return null
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const chunk of body) {
        const part = chunk as Buffer
        total += part.length
        // The size of the head can be stale by the time the body is read
        if (total > maxBytes) {
          body.destroy()
          throw new Error('the object is bigger than the limit')
        }
        chunks.push(part)
      }
    } catch (error) {
      // A connection lost half way through is the store not being there, as before the first byte
      throw unavailable(error)
    }
    return Buffer.concat(chunks)
  }

  // The first `bytes` of an object, to look at what a file is without reading it all. With `ifMatch`
  // they are the bytes of the object whose ETag was checked: a file put there since gives null, like
  // an object that is not there, instead of bytes of another file.
  async readStart(key: string, bytes: number, ifMatch?: string): Promise<Buffer | null> {
    try {
      const object = await within(this.timeouts.operationMs, options =>
        this.s3.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Range: `bytes=0-${bytes - 1}`,
            ...(ifMatch === undefined ? {} : { IfMatch: ifMatch })
          }),
          options
        )
      )
      if (object.Body === undefined) return null
      const body = object.Body as Readable
      // A store that ignores `Range` answers the whole object: read no more than was asked for
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of body) {
        chunks.push(chunk as Buffer)
        total += (chunk as Buffer).length
        if (total >= bytes) {
          body.destroy()
          break
        }
      }
      return Buffer.concat(chunks).subarray(0, bytes)
    } catch (error) {
      const status = statusOf(error)
      if (status === HttpStatusCodes.NOT_FOUND || status === HttpStatusCodes.PRECONDITION_FAILED) {
        return null
      }
      // A range over an empty object is a 416: there are no bytes to look at
      if (status === HttpStatusCodes.RANGE_NOT_SATISFIABLE) return Buffer.alloc(0)
      // The send is mapped by `within`; this maps a connection lost while the bytes are read
      throw unavailable(error)
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType
        })
      )
    } catch (error) {
      throw unavailable(error)
    }
  }

  // A body of unknown length, sent in parts as it is read: what is too big to hold (an export). When
  // the stream fails the upload is aborted, so no half of the object is left behind.
  async putStream(key: string, body: Readable, contentType: string): Promise<void> {
    const upload = new Upload({
      client: this.s3,
      params: { Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }
    })
    // What the body itself fails with reaches the caller as it is, whatever its name
    let bodyError: unknown
    body.once('error', error => {
      bodyError = error
    })
    try {
      await upload.done()
    } catch (error) {
      await upload.abort().catch(() => undefined)
      throw error === bodyError ? error : unavailable(error)
    }
  }

  // null when there is no such object; any other failure (network, a broken request) is thrown
  async head(key: string): Promise<StoredObject | null> {
    try {
      const head = await within(this.timeouts.operationMs, options =>
        this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), options)
      )
      return {
        contentLength: head.ContentLength ?? 0,
        contentType: head.ContentType,
        etag: head.ETag
      }
    } catch (error) {
      if (statusOf(error) === HttpStatusCodes.NOT_FOUND) return null
      throw error
    }
  }

  // Server side: the bytes do not pass through the api. The type travels with the object. With
  // `ifMatch` the copy happens only if the source is still the object whose ETag was checked, so a
  // file replaced in between is refused (false) instead of promoted.
  async copy(fromKey: string, toKey: string, ifMatch?: string): Promise<boolean> {
    try {
      await within(this.timeouts.copyMs, options =>
        this.s3.send(
          new CopyObjectCommand({
            Bucket: this.bucket,
            Key: toKey,
            CopySource: `${this.bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`,
            MetadataDirective: 'COPY',
            ...(ifMatch === undefined ? {} : { CopySourceIfMatch: ifMatch })
          }),
          options
        )
      )
      return true
    } catch (error) {
      if (statusOf(error) === HttpStatusCodes.PRECONDITION_FAILED) return false
      throw error
    }
  }

  // One page of the objects under a prefix, in key order; `next` is the token for the following page
  async list(prefix: string, token?: string): Promise<StoredObjectPage> {
    const page = await within(this.timeouts.operationMs, options =>
      this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token
        }),
        options
      )
    )
    return {
      objects: (page.Contents ?? []).flatMap(item =>
        item.Key === undefined || item.LastModified === undefined
          ? []
          : [{ key: item.Key, lastModified: item.LastModified }]
      ),
      next: page.IsTruncated === true ? page.NextContinuationToken : undefined
    }
  }

  // Deleting a key that is not there is not an error (S3 answers 204)
  async delete(key: string): Promise<void> {
    await within(this.timeouts.operationMs, options =>
      this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), options)
    )
  }

  // Readiness: the bucket exists and the credentials can reach it. The request is cut when the time
  // is up, retries included: a probe that hangs must not leave sockets and retries behind.
  async checkBucket(timeoutMs: number): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }), {
      abortSignal: AbortSignal.timeout(timeoutMs)
    })
  }

  // What the bucket has of the protections TDD_03 §7.3 asks for. Each one is asked on its own, and a question the
  // store does not answer (no permission, a compatible store without the call) is `unknown`, never `on`.
  async inspectProtection(timeoutMs: number): Promise<BucketProtectionReport> {
    const options = { abortSignal: AbortSignal.timeout(timeoutMs) }
    const [encryption, versioning] = await Promise.all([
      this.s3
        .send(new GetBucketEncryptionCommand({ Bucket: this.bucket }), options)
        .then(answer =>
          // A rule that names no algorithm encrypts nothing (one that only sets BucketKeyEnabled)
          (answer.ServerSideEncryptionConfiguration?.Rules ?? []).some(
            rule => rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm !== undefined
          )
            ? BucketProtectionStates.ON
            : BucketProtectionStates.OFF
        )
        .catch((error: unknown) => {
          if ((error as { name?: string }).name === ENCRYPTION_NOT_CONFIGURED) {
            return BucketProtectionStates.OFF
          }
          return this.unanswered(BucketProtections.ENCRYPTION, error)
        }),
      this.s3
        .send(new GetBucketVersioningCommand({ Bucket: this.bucket }), options)
        .then(answer =>
          answer.Status === BucketVersioningStatus.Enabled
            ? BucketProtectionStates.ON
            : BucketProtectionStates.OFF
        )
        .catch((error: unknown) => this.unanswered(BucketProtections.VERSIONING, error))
    ])
    return {
      [BucketProtections.ENCRYPTION]: encryption,
      [BucketProtections.VERSIONING]: versioning
    }
  }

  // Why a question was not answered (no permission on the bucket, a timeout, a store without the call) is in the log by the
  // name of the error: the gauge says only that the protection is not shown to be on
  private unanswered(protection: string, error: unknown): typeof BucketProtectionStates.UNKNOWN {
    this.logger.warn(
      `the bucket did not answer about ${protection}: ${isStorageUnavailableError(error) ? error.reason : ((error as { name?: string }).name ?? 'unknown error')}`
    )
    return BucketProtectionStates.UNKNOWN
  }

  onApplicationShutdown(): void {
    this.s3.destroy()
  }
}
