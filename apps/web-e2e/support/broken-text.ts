import type { BrowserContext, Page } from '@playwright/test'

// The production build precompiles the messages, and a call that leaves out an argument of one then
// writes "undefined" or "NaN" in its place without a word in the console (a development build and
// the unit specs still report it). So the words a case leaves on the screen are looked at.
// Nothing is asked of what follows: a unit is often written right after its argument (`{hours}h`)
const BROKEN_WORD = /(?<![\w.])undefined|(?<![A-Za-z.])NaN/

export function brokenTextsOf(texts: readonly string[]): string[] {
  return texts.flatMap(text => text.split('\n')).filter(line => BROKEN_WORD.test(line))
}

// What a person reads or hears: the text of the page and the names given by attributes
async function wordsOf(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    document.body?.innerText ?? '',
    ...Array.from(
      document.querySelectorAll('[aria-label], [placeholder], [title], [alt]'),
      element =>
        ['aria-label', 'placeholder', 'title', 'alt']
          .map(name => element.getAttribute(name) ?? '')
          .join('\n')
    )
  ])
}

// Only the pages still open, as they are when the case ends: what was drawn and left is not seen
export async function brokenTextsIn(context: BrowserContext, origin: string): Promise<string[]> {
  const pages = context.pages().filter(page => page.url().startsWith(origin))
  const words = await Promise.all(pages.map(settledWordsOf))
  return brokenTextsOf(words.flat())
}

// A case may end while its page still navigates: it is read again once loaded. A page that cannot be
// read then fails the case, since silence here would pass what nobody looked at
async function settledWordsOf(page: Page): Promise<string[]> {
  try {
    return await wordsOf(page)
  } catch {
    if (page.isClosed()) return []
    await page.waitForLoadState()
    return wordsOf(page)
  }
}
