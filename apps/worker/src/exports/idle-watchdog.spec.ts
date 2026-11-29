import { IdleWatchdog } from './idle-watchdog'
import { ZipIdleTimeoutError } from './media-zip-export.source'

describe('IdleWatchdog', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('fails when nothing moves for the limit', async () => {
    const watchdog = new IdleWatchdog(1000)
    const result = expect(watchdog.expired).rejects.toBeInstanceOf(ZipIdleTimeoutError)
    jest.advanceTimersByTime(1000)
    await result
    watchdog.stop()
  })

  it('does not fail while something moves inside the limit', async () => {
    const watchdog = new IdleWatchdog(1000)
    let failed = false
    watchdog.expired.catch(() => {
      failed = true
    })
    for (let i = 0; i < 10; i += 1) {
      jest.advanceTimersByTime(800)
      watchdog.touch()
    }
    await Promise.resolve()
    expect(failed).toBe(false)
    watchdog.stop()
  })

  it('starts no timer when it is touched after stop', () => {
    const watchdog = new IdleWatchdog(1000)
    watchdog.stop()
    jest.advanceTimersByTime(5000)
    watchdog.touch()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('moves the clock once for a hundred touches in the same instant', () => {
    const watchdog = new IdleWatchdog(1000)
    const timers = jest.spyOn(global, 'setTimeout')
    for (let i = 0; i < 100; i += 1) watchdog.touch()
    // All of them inside the first interval after the clock was set: none sets another timer
    expect(timers).not.toHaveBeenCalled()
    jest.advanceTimersByTime(300)
    for (let i = 0; i < 100; i += 1) watchdog.touch()
    expect(timers).toHaveBeenCalledTimes(1)
    watchdog.stop()
  })

  it('never keeps the process alive', () => {
    const watchdog = new IdleWatchdog(1000)
    const timer = (watchdog as unknown as { timer: NodeJS.Timeout }).timer
    expect(timer.hasRef()).toBe(false)
    watchdog.stop()
  })
})
