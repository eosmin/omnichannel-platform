import { brokenTextsIn, brokenTextsOf, type ReadablePage } from '../support/broken-text'
import { expect, test } from '../support/test'

test('tells the words a message without its argument writes', () => {
  expect(brokenTextsOf(['Order undefined\nTotal: NaN', 'Page 1 of 2', '(undefined)'])).toEqual([
    'Order undefined',
    'Total: NaN',
    '(undefined)'
  ])
  // The unit is written right after the argument: `{speed}x`, `{hours}h`
  expect(brokenTextsOf(['Speed: undefinedx', 'in undefinedh', 'NaNm left'])).toHaveLength(3)
  expect(brokenTextsOf(['Nanette', 'banana', 'BaNaNa', 'window.undefined'])).toEqual([])
})

const ORIGIN = 'http://web.test'

// A page whose first reads fail, as one that is navigating does
function pageThatFails(times: number, closed = false): ReadablePage {
  let left = times
  return {
    url: () => `${ORIGIN}/x`,
    isClosed: () => closed,
    waitForLoadState: () => Promise.resolve(),
    evaluate: () => {
      if (left === 0) return Promise.resolve(['Total: undefined'])
      left -= 1
      return Promise.reject(new Error('Execution context was destroyed'))
    }
  }
}

const contextOf = (page: ReadablePage): { pages: () => ReadablePage[] } => ({ pages: () => [page] })

test('reads again a page that was navigating, and fails on one that never reads', async () => {
  expect(await brokenTextsIn(contextOf(pageThatFails(3)), ORIGIN)).toEqual(['Total: undefined'])
  await expect(brokenTextsIn(contextOf(pageThatFails(100)), ORIGIN)).rejects.toThrow('destroyed')
  expect(await brokenTextsIn(contextOf(pageThatFails(100, true)), ORIGIN)).toEqual([])
})
