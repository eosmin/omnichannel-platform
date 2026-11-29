import { pipeline, type Readable, Transform } from 'node:stream'
import { finished } from 'node:stream/promises'

import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'
import { ZipFile } from 'yazl'

import { errorName } from '@platform/core/errors'
import { ExportContentTypes, ExportLimits, MEDIA_ZIP_MISSING_ENTRY } from '@platform/core/exports'
import { AllowedContentTypes } from '@platform/core/storage'
import { StorageService } from '@platform/core/storage-module'

import { IdleWatchdog } from './idle-watchdog'
import { type ZipSource, ZipEmptyError, ZipIdleTimeoutError } from './media-zip-export.source'
import { ZipEntryNames } from './zip-entry-names'

// Images, video, audio and Office files are compressed already: deflating them again costs CPU for
// nothing. Only plain text and PDF are worth it (the Office types are the ones with `openxml`).
const COMPRESSIBLE: ReadonlySet<string> = new Set(
  AllowedContentTypes.DOCUMENT.filter(type => !type.includes('openxml'))
)

// Streams a ZIP into the bucket while it reads the files from it, one at a time: neither the ZIP nor
// a file is ever held whole, so a ZIP of the most it may hold needs no more memory than a small one.
@Injectable()
export class ZipExportWriter {
  constructor(
    private readonly storage: StorageService,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(ZipExportWriter.name)
  }

  // Nothing is left at the key when the source or a file fails. `rowCount` is the files in the ZIP.
  async write(
    key: string,
    source: ZipSource,
    onFile?: (done: number) => void,
    idleMs: number = ExportLimits.ZIP_IDLE_TIMEOUT_MS
  ): Promise<{ rowCount: number }> {
    const idle = new IdleWatchdog(idleMs)
    const zip = new ZipFile()
    // yazl hands out a PassThrough, typed as the bare NodeJS.ReadableStream interface
    const zipOutput = zip.outputStream as Readable
    // What goes to the bucket passes through here, so that a ZIP that is being sent counts as alive (the bucket may be slow, not stuck).
    // It holds one chunk at most: a chunk goes in when the bucket took the one before, so the clock follows what the bucket takes and not
    // what the buffers of the ZIP could hold ahead of it
    const output = zipOutput.pipe(
      new Transform({
        highWaterMark: 1,
        transform(chunk: Buffer, _encoding, done) {
          idle.touch()
          done(null, chunk)
        }
      })
    )
    const destroyOutput = (failure: Error): void => {
      // The error travels on the stream the upload reads; the one behind the pipe is only closed (it has no reader of its error)
      zipOutput.destroy()
      output.destroy(failure)
    }
    const names = new ZipEntryNames()
    // The report is told apart from a customer's file called the same
    names.reserve(MEDIA_ZIP_MISSING_ENTRY)
    // The file being read (the one of the bucket and the pass-through that counts its bytes), or null
    let current = null as Readable[] | null
    // Set when the ZIP is given up: a feed that wakes up late (a bucket call that finally answers) must open nothing more
    let aborted = false
    const closeCurrent = (failure: Error): void => {
      for (const stream of current ?? []) stream.destroy(failure)
    }
    let rowCount = 0
    const missing: string[] = []
    let feedError: unknown

    const upload = this.storage.putStream(key, output, ExportContentTypes.ZIP)
    // If the upload dies, stop reading: the loop below is waiting on a file nobody will pull
    const uploading = upload.catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error('the upload failed')
      closeCurrent(failure)
      destroyOutput(failure)
      throw error
    })

    const feed = async (): Promise<void> => {
      try {
        for await (const entry of source.entries()) {
          if (aborted) return
          idle.touch()
          const body = await this.storage.stream(entry.key)
          if (aborted) {
            body?.destroy()
            return
          }
          idle.touch()
          if (body === null) {
            // Gone from the bucket: the ZIP holds the rest rather than nothing
            this.logger.warn({ key: entry.key }, 'a file of a ZIP is not in the bucket')
            missing.push(entry.filename)
            continue
          }
          // The bytes of the file pass through a tap that tells the watchdog. A bare 'data' listener on the body would start it flowing
          // before the ZIP pulls it, and the bytes would be lost
          const tap = new Transform({
            transform(chunk: Buffer, _encoding, done) {
              idle.touch()
              done(null, chunk)
            }
          })
          // Destroys both ends if one fails, so that `read` settles
          pipeline(body, tap, () => undefined)
          current = [body, tap]
          // The next file is not opened until this one was read to its end
          const read = finished(tap)
          zip.addReadStream(tap, names.next(entry.filename), {
            mtime: entry.modifiedAt,
            compress: COMPRESSIBLE.has(entry.contentType)
          })
          rowCount += 1
          await read
          onFile?.(rowCount)
          current = null
        }
        // The member must be able to tell that the ZIP holds fewer files than the gallery showed
        if (missing.length > 0 && rowCount > 0) {
          zip.addBuffer(
            Buffer.from(`${missing.map(missingLine).join('\n')}\n`, 'utf8'),
            MEDIA_ZIP_MISSING_ENTRY,
            { compress: false }
          )
        }
        zip.end()
      } catch (error) {
        feedError = error
        this.logger.error({ errorName: errorName(error) }, 'a ZIP could not be written')
        const failure = error instanceof Error ? error : new Error('the ZIP failed')
        closeCurrent(failure)
        destroyOutput(failure)
        throw error
      }
    }

    // The first failure wins; the other branch ends because the streams are destroyed
    try {
      // `expired` never settles unless the ZIP stalls: it is raced, not awaited with the others
      await Promise.race([Promise.all([uploading, feed()]), idle.expired])
    } catch (error) {
      if (error instanceof ZipIdleTimeoutError) {
        // The feed may be waiting on the bucket or the database, which no stream can wake: destroying the streams ends what can end,
        // and the upload is not left open
        this.logger.error({ idleMs }, 'a ZIP was given up: it made no progress')
        const failure = error
        aborted = true
        closeCurrent(failure)
        destroyOutput(failure)
        throw error
      }
      // The upload also dies when the feed destroys the stream: the cause is the feed's
      throw feedError ?? error
    } finally {
      idle.stop()
    }
    // Every file was gone from the bucket: an empty ZIP is no export
    if (rowCount === 0) throw new ZipEmptyError()
    return { rowCount }
  }
}

// A name is the customer's: a line break in it would pass for two names
const missingLine = (filename: string): string => filename.replace(/[\r\n]+/g, ' ')
