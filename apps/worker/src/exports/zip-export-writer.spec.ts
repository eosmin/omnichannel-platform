import { once } from 'node:events'
import { Readable } from 'node:stream'

import type { PinoLogger } from 'nestjs-pino'

import { ExportLimits } from '@platform/core/exports'
import { AllowedContentTypes } from '@platform/core/storage'
import type { StorageService } from '@platform/core/storage-module'

import { type ZipEntry, type ZipSource, ZipIdleTimeoutError } from './media-zip-export.source'
import { ZipExportWriter } from './zip-export-writer'

const SLOW_READ_BYTES = 8192
const STORED = 'image/png'
// A type the writer deflates: with deflate the small chunks of a file do not come out of yazl until the file ends, so while the file is
// being read the only sign of life is the bytes the file itself sends
const DEFLATED = AllowedContentTypes.DOCUMENT.find(type => !type.includes('openxml')) as string

const entry = (key: string, filename: string, contentType = STORED): ZipEntry => ({
  key,
  filename,
  contentType,
  modifiedAt: new Date('2026-11-01T00:00:00Z')
})

interface Built {
  writer: ZipExportWriter
  written: () => Buffer
  uploadEnded: () => boolean
  logger: { setContext: jest.Mock; warn: jest.Mock; error: jest.Mock }
}

// `uploadDelayMs` is how long the bucket takes to take each chunk
function build(
  present: Set<string>,
  open: (key: string) => Readable = key => Readable.from([Buffer.from(key)]),
  uploadDelayMs = 0,
  // With it the bucket takes the ZIP 8 KB at a time, one per delay (a for-await would take all that is buffered at once)
  slowRead = false
): Built {
  let ended = false
  const chunks: Buffer[] = []
  const storage = {
    putStream: async (_key: string, body: Readable): Promise<void> => {
      try {
        if (slowRead) {
          while (!body.readableEnded) {
            const chunk = body.read(SLOW_READ_BYTES) as Buffer | null
            if (chunk === null) {
              // More comes, or the end does: `readable` is also what announces the end, but `end` is awaited too so that it never hangs
              await Promise.race([once(body, 'readable'), once(body, 'end')])
              continue
            }
            chunks.push(chunk)
            await new Promise(resolve => setTimeout(resolve, uploadDelayMs))
          }
          return
        }
        for await (const chunk of body) {
          chunks.push(chunk as Buffer)
          if (uploadDelayMs > 0) await new Promise(resolve => setTimeout(resolve, uploadDelayMs))
        }
      } finally {
        ended = true
      }
    },
    stream: (key: string) => Promise.resolve(present.has(key) ? open(key) : null)
  }
  const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn() }
  return {
    writer: new ZipExportWriter(
      storage as unknown as StorageService,
      logger as unknown as PinoLogger
    ),
    written: () => Buffer.concat(chunks),
    uploadEnded: () => ended,
    logger
  }
}

const sourceOf = (...files: [string, string, string?][]): ZipSource => ({
  count: () => Promise.resolve(files.length),
  entries: () =>
    Readable.from(files.map(([key, filename, type]) => entry(key, filename, type))) as never
})

// Waits for a condition that a stream settles on its own time, up to a ceiling, instead of a fixed pause
async function until(condition: () => boolean, ceilingMs = 3000): Promise<void> {
  const start = Date.now()
  while (!condition() && Date.now() - start < ceilingMs) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('ZipExportWriter', () => {
  it('lists the files that were gone from the bucket in missing.txt', async () => {
    const { writer, written } = build(new Set(['k1']))
    const result = await writer.write('out', sourceOf(['k1', 'a.png'], ['k2', 'lost.png']))

    expect(result.rowCount).toBe(1)
    const text = written().toString('latin1')
    expect(text).toContain('missing.txt')
    expect(text).toContain('lost.png\n')
  })

  it('adds no missing.txt when every file was there', async () => {
    const { writer, written } = build(new Set(['k1']))
    await writer.write('out', sourceOf(['k1', 'a.png']))
    expect(written().toString('latin1')).not.toContain('missing.txt')
  })

  it('numbers a customer file called missing.txt instead of the report', async () => {
    const { writer, written } = build(new Set(['k1']))
    await writer.write('out', sourceOf(['k1', 'missing.txt'], ['k2', 'lost.png']))
    const text = written().toString('latin1')
    expect(text).toContain('missing (2).txt')
  })

  it('keeps every byte of every file, also when the upload is slower than the files', async () => {
    const bodies: Record<string, string> = { k1: 'A'.repeat(20_000), k2: 'B'.repeat(20_000) }
    const { writer, written } = build(
      new Set(['k1', 'k2']),
      key => Readable.from([Buffer.from(bodies[key] as string)]),
      5
    )

    await writer.write('out', sourceOf(['k1', 'a.png'], ['k2', 'b.png']))

    const text = written().toString('latin1')
    expect(text).toContain(bodies['k1'] as string)
    expect(text).toContain(bodies['k2'] as string)
  })
})

describe('ZipExportWriter, the idle timeout', () => {
  // Wide margins on purpose: a loaded CI machine may be late by tens of milliseconds, and a gap must stay far under the limit
  const IDLE_MS = 300

  // A file that sends `chunks` small chunks `gapMs` apart: a slow bucket that keeps moving
  const trickle = (chunks: number, gapMs: number): Readable => {
    let sent = 0
    return new Readable({
      read() {
        setTimeout(() => {
          sent += 1
          this.push(sent > chunks ? null : Buffer.from('x'))
        }, gapMs)
      }
    })
  }

  it('gives up a file that stops sending, destroys it and ends the upload', async () => {
    const stalled = new Readable({ read: () => undefined })
    const { writer, uploadEnded } = build(new Set(['k1']), () => stalled)

    await expect(
      writer.write('out', sourceOf(['k1', 'a.png']), undefined, IDLE_MS)
    ).rejects.toBeInstanceOf(ZipIdleTimeoutError)

    expect(stalled.destroyed).toBe(true)
    // The upload sees its stream die on the next turns of the loop
    await until(uploadEnded)
    expect(uploadEnded()).toBe(true)
  })

  it('gives up a ZIP that never receives a byte from the bucket', async () => {
    const { writer, written } = build(
      new Set(['k1']),
      () => new Readable({ read: () => undefined })
    )

    await expect(
      writer.write('out', sourceOf(['k1', 'a.png', DEFLATED]), undefined, IDLE_MS)
    ).rejects.toBeInstanceOf(ZipIdleTimeoutError)

    // No end of ZIP was written: nothing that looks like a whole file went to the bucket
    expect(written().toString('latin1')).not.toContain('PK\u0005\u0006')
  })

  it('gives up when the bucket never answers for the next file', async () => {
    const { writer } = build(new Set(['k1']))
    const storage = (writer as unknown as { storage: { stream: () => Promise<null> } }).storage
    storage.stream = () => new Promise(() => undefined)

    await expect(
      writer.write('out', sourceOf(['k1', 'a.png']), undefined, IDLE_MS)
    ).rejects.toBeInstanceOf(ZipIdleTimeoutError)
  })

  it('opens nothing more when the bucket answers after the ZIP was given up', async () => {
    const { writer } = build(new Set(['k1']))
    const late = new Readable({ read: () => undefined })
    const storage = (writer as unknown as { storage: { stream: () => Promise<Readable> } }).storage
    storage.stream = () => new Promise(resolve => setTimeout(() => resolve(late), IDLE_MS * 2))

    await expect(
      writer.write('out', sourceOf(['k1', 'a.png']), undefined, IDLE_MS)
    ).rejects.toBeInstanceOf(ZipIdleTimeoutError)
    await until(() => late.destroyed)

    expect(late.destroyed).toBe(true)
  })

  it('gives up when the source of the list stops answering', async () => {
    const { writer } = build(new Set(['k1']))
    const source: ZipSource = {
      count: () => Promise.resolve(1),
      // eslint-disable-next-line require-yield
      entries: async function* () {
        await new Promise(() => undefined)
      }
    }

    await expect(writer.write('out', source, undefined, IDLE_MS)).rejects.toBeInstanceOf(
      ZipIdleTimeoutError
    )
  })

  // Only the bytes that the file sends keep the clock: deflate holds a small file back until it ends, so nothing reaches the bucket
  // meanwhile (it fails if the bytes of the file do not move the clock)
  it('does not cut a deflated file that is slow as a whole but never still for the idle time', async () => {
    // 8 chunks, 100 ms apart: 800 ms in all, far over the limit, never 300 ms without a byte
    const { writer } = build(new Set(['k1']), () => trickle(8, 100))

    const result = await writer.write(
      'out',
      sourceOf(['k1', 'a.pdf', DEFLATED]),
      undefined,
      IDLE_MS
    )

    expect(result.rowCount).toBe(1)
  })

  // Only the chunks sent to the bucket keep the clock: the file was read at once and what is left is the bucket taking the ZIP, a chunk
  // at a time, slowly (it fails if the chunks sent to the bucket do not move the clock)
  it('does not cut a ZIP whose file was read at once and whose upload is slow', async () => {
    // 120 chunks of 1 KB sent at once, then nothing more from the file
    const burst = Array.from({ length: 120 }, () => Buffer.alloc(1024, 7))
    // The bucket takes 8 KB each 100 ms: what the buffers between the file and the bucket still hold when the file ended takes longer
    // than the limit to be taken, and no gap does
    const { writer } = build(new Set(['k1']), () => Readable.from(burst), 100, true)

    const result = await writer.write('out', sourceOf(['k1', 'a.png']), undefined, IDLE_MS)

    expect(result.rowCount).toBe(1)
  })

  it('answers with the limit of the exports when it is not told another', async () => {
    const timers = jest.spyOn(global, 'setTimeout')
    try {
      const { writer } = build(new Set(['k1']))
      await writer.write('out', sourceOf(['k1', 'a.png']))
      expect(timers.mock.calls.map(call => call[1])).toContain(ExportLimits.ZIP_IDLE_TIMEOUT_MS)
    } finally {
      timers.mockRestore()
    }
  })

  it('logs the give up with the limit and no key of the bucket', async () => {
    const { writer, logger } = build(new Set(['k1']), () => new Readable({ read: () => undefined }))

    await expect(
      writer.write('secret/key/out.zip', sourceOf(['k1', 'a.png']), undefined, IDLE_MS)
    ).rejects.toBeInstanceOf(ZipIdleTimeoutError)

    const logged = JSON.stringify(logger.error.mock.calls)
    expect(logged).toContain(String(IDLE_MS))
    expect(logged).not.toContain('secret/key')
    expect(logged).not.toContain('k1')
  })
})
