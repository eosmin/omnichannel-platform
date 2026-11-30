import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

// A fiscal document that a person gave up (`abandoned`, D16-B) is not alive, like a voided one. A reader that says "not voided" for a PURCHASE invoice
// and forgets `abandoned` would count a given-up invoice as alive again (the record could not be voided or invoiced again). This test finds every
// reader of the form "status is not voided" in the code of the apps and libs: each one is either one of the sale documents, the credit notes or
// the remission notes (they are never abandoned: the database says so) and is listed here with how many there are, or it names `ABANDONED` too.
// A new reader that is in neither place fails, so the next one is not found in production.

const ROOT = resolve(__dirname, '../..')
// Every form of "this document is not voided": `not: VOIDED`, `notIn: [... VOIDED ...]` (on several lines too), `!== VOIDED`, `!= 'voided'` and
// `<> 'voided'` / `<> ${VOIDED}` in SQL. Read over the whole text of the file, so a reader broken over lines is found.
const NOT_VOIDED =
  /not: (?:FiscalDocumentStatus\.VOIDED|'voided')|(?:!==|!=) *\(?(?:FiscalDocumentStatus\.VOIDED|'voided')|<> *(?:\$\{FiscalDocumentStatus\.VOIDED\}|'voided')|notIn: \[[^\]]*VOIDED[^\]]*\]/gu

// file (from the root) -> the readers of documents that are never abandoned (a sale, a credit note, a remission note), by count
const NEVER_ABANDONED: Readonly<Record<string, number>> = {
  'apps/worker/src/finance/books-reconciler.service.ts': 1,
  'libs/fiscal/runtime/src/fiscal-sweep.service.ts': 2,
  // 8 filters of a sale document or a credit note, and 3 checks of a sale or of a credit note that was voided (`!== VOIDED`)
  'libs/fiscal/runtime/src/fiscal-documents.service.ts': 11
}

const SKIPPED = new Set(['node_modules', 'generated', 'dist', '.next', '.nx'])
function sources(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) sources(path, found)
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) found.push(path)
  }
  return found
}

describe('the readers of "not voided" know the abandoned status', () => {
  const found = new Map<string, { line: number; text: string }[]>()
  beforeAll(() => {
    for (const top of ['apps', 'libs', 'scripts']) {
      for (const file of sources(join(ROOT, top))) {
        const text = readFileSync(file, 'utf8')
        if (!text.includes('VOIDED') && !text.includes("'voided'")) continue
        for (const hit of text.matchAll(NOT_VOIDED)) {
          const line = text.slice(0, hit.index).split('\n').length
          const key = relative(ROOT, file)
          found.set(key, [...(found.get(key) ?? []), { line, text: hit[0] }])
        }
      }
    }
  })

  it('has every reader either treating abandoned or listed as a reader of documents that are never abandoned', () => {
    const untreated: string[] = []
    for (const [file, hits] of found) {
      const treating = hits.filter(hit => hit.text.includes('ABANDONED'))
      const rest = hits.length - treating.length
      const allowed = NEVER_ABANDONED[file] ?? 0
      if (rest !== allowed) {
        untreated.push(
          `${file}: ${rest} reader(s) of "not voided" do not name ABANDONED, ${allowed} are listed`
        )
      }
    }
    for (const file of Object.keys(NEVER_ABANDONED)) {
      if (!found.has(file))
        untreated.push(`${file}: listed but it has no reader of "not voided" any more`)
    }
    expect(untreated).toEqual([])
  })

  it('sees the readers of the purchase invoices that treat it (a mutant that drops ABANDONED from one is found)', () => {
    const treated = [...found.values()].flat().filter(hit => hit.text.includes('ABANDONED'))
    expect(treated.length).toBeGreaterThanOrEqual(5)
  })
})
