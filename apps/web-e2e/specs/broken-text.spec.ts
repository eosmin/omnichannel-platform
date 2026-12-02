import { brokenTextsOf } from '../support/broken-text'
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
