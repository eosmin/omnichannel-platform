import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const WEB = resolve(__dirname, '../..')
const read = (path: string): string => readFileSync(resolve(WEB, path), 'utf8')

const sources = (folder: string): string[] =>
  readdirSync(resolve(WEB, folder), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.tsx') && !name.endsWith('.spec.tsx'))
    .map(name => relative(WEB, join(WEB, folder, name)))

// The opening tag of every link that goes back: a `<Link>` whose first child is the left arrow
const backLinks = [...sources('app'), ...sources('components')].flatMap(path =>
  [...read(path).matchAll(/<Link\b((?:(?!<\/?Link\b)[\s\S])*?)>\s*<ArrowLeft\b/g)]
    // A link drawn by `<Button asChild>` takes the size of the button, which is already 44 px for a finger
    .filter(found => !/<Button asChild[^<]*>\s*$/.test(found.input.slice(0, found.index)))
    .map(found => [path, found[1] ?? ''] as const)
)

// A finger needs 44 px; a mouse needs 24 px (WCAG 2.5.8). jsdom has no layout, so these keep the classes that give
// the size. Of these, `apps/web-e2e/specs/touch-targets.spec.ts` measures the boxes of the row buttons on a phone
// and of the link back from the reports
describe('touch targets', () => {
  // The exact list: a link that stops matching the scan must not leave the guard in silence
  it('finds the links that go back', () => {
    expect(backLinks.map(([path]) => path).sort()).toEqual([
      'app/org/count-page.tsx',
      'app/org/transfer-detail-page.tsx',
      'app/s/analytics-reports-page.tsx',
      'app/s/order-detail-page.tsx',
      'app/s/return-detail-page.tsx',
      'app/s/store-remittance-import-page.tsx',
      'app/s/store-remittance-page.tsx',
      'components/inbox/conversation-header.tsx',
      'components/settings/settings-frame.tsx'
    ])
  })

  it.each(backLinks)('gives the back link of %s a finger-sized box', (_path, tag) => {
    expect(tag).toMatch(/pointer-coarse:(?:min-h-11|size-11)/)
  })

  it('draws the arrow of the resolve button of a row at least 24 px wide', () => {
    const source = read('components/inbox/row-resolve-button.tsx')
    expect(source).toContain('w-6 rounded-r-md pointer-coarse:w-11')
  })

  it('lets a finger hit the label of the confirmation of a seller data decision', () => {
    const source = read('components/finance/dsr-seller-decision-dialog.tsx')
    expect(source).toMatch(/htmlFor=\{confirmId\}\s+className="[^"]*pointer-coarse:min-h-11[^"]*"/)
  })
})
