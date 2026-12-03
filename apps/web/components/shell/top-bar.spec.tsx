import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// jsdom has no layout: what keeps the name of the page readable beside a long store name on a phone is read from the source
describe('the top bar on a phone', () => {
  it('lets the store name give way first', () => {
    expect(readFileSync(join(__dirname, 'top-bar.tsx'), 'utf8')).toContain(
      'min-w-28 shrink max-md:min-w-20 max-md:shrink-[1000]'
    )
  })
})
