// The production build precompiles the messages, and a call that leaves out an argument of one then
// writes "undefined" or "NaN" in its place without a word in the console (a development build and
// the unit specs still report it). So the words a case leaves on the screen are looked at.
// Nothing is asked of what follows: a unit is often written right after its argument (`{hours}h`)
const BROKEN_WORD = /(?<![\w.])undefined|(?<![A-Za-z.])NaN/

export function brokenTextsOf(texts: readonly string[]): string[] {
  return texts.flatMap(text => text.split('\n')).filter(line => BROKEN_WORD.test(line))
}

// A navigation still running when a case ends makes a read fail: it is tried again, a few times
const READ_ATTEMPTS = 5
const READ_PAUSE_MS = 200

// What is asked of a page of Playwright, so that a spec can stand in for one that fails
export interface ReadablePage {
  url: () => string
  isClosed: () => boolean
  waitForLoadState: () => Promise<void>
  evaluate: (read: () => string[]) => Promise<string[]>
}

// What a person reads or hears: the text of the page and the names given by attributes
function wordsOnScreen(): string[] {
  return [
    document.body?.innerText ?? '',
    ...Array.from(
      document.querySelectorAll('[aria-label], [placeholder], [title], [alt]'),
      element =>
        ['aria-label', 'placeholder', 'title', 'alt']
          .map(name => element.getAttribute(name) ?? '')
          .join('\n')
    )
  ]
}

// A page that never reads fails the case, since silence would pass what nobody looked at
async function wordsOf(page: ReadablePage): Promise<string[]> {
  let failure: unknown
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    try {
      return await page.evaluate(wordsOnScreen)
    } catch (error) {
      failure = error
      if (page.isClosed()) return []
      await page.waitForLoadState().catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, READ_PAUSE_MS))
    }
  }
  throw failure
}

// Only the pages still open, as they are when the case ends: what was drawn and left is not seen
export async function brokenTextsIn(
  context: { pages: () => ReadablePage[] },
  origin: string
): Promise<string[]> {
  const pages = context.pages().filter(page => page.url().startsWith(origin))
  const words = await Promise.all(pages.map(wordsOf))
  return brokenTextsOf(words.flat())
}
