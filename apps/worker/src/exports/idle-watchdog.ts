import { ZipIdleTimeoutError } from './media-zip-export.source'

// How often at most the clock is moved: a chunk arrives many times a second, and the limit is minutes
const MAX_TOUCH_INTERVAL_MS = 1000

// Fails when nothing has moved for `ms`: `touch` is called at every sign of life (a file opened, a chunk read from the bucket, a chunk
// sent to it). It is a pause between bytes and not the time of the whole ZIP, so a big ZIP that keeps moving is never cut.
export class IdleWatchdog {
  readonly expired: Promise<never>
  private timer: NodeJS.Timeout | undefined
  private lastTouch = 0
  private stopped = false
  private fail: (error: Error) => void = () => undefined

  constructor(private readonly ms: number) {
    this.expired = new Promise<never>((_resolve, reject) => {
      this.fail = reject
    })
    // Nobody may be awaiting it yet when it rejects: the race in `write` is the one that reads it
    this.expired.catch(() => undefined)
    this.arm()
  }

  touch(): void {
    // After `stop` a late chunk (a stream that was destroyed and still talks) must not start a timer nobody clears
    if (this.stopped) return
    // The limit is moved at most once per interval, so the timer fires at most that much early
    if (Date.now() - this.lastTouch < Math.min(MAX_TOUCH_INTERVAL_MS, this.ms / 4)) return
    this.arm()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  private arm(): void {
    clearTimeout(this.timer)
    this.lastTouch = Date.now()
    this.timer = setTimeout(() => this.fail(new ZipIdleTimeoutError()), this.ms)
    // A pending limit never keeps the process alive
    this.timer.unref()
  }
}
