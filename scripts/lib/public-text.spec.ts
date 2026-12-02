import { checkPublicText, findPrivateReferences } from './public-text'

// The samples are put together at run time: this file is scanned by the validator it tests
const join = (...parts: string[]): string => parts.join('')
const FOLDER = join('qa-', 'reportes-2030-01-01')
const HOME = join('/Us', 'ers/someone')

describe('findPrivateReferences', () => {
  it.each([
    ['a private folder', `see \`${FOLDER}/matrix.md\``],
    ['a folder under the home directory', join('notes in `~/q', 'a-notes/x.md`')],
    [
      'the private folder of the owner by description',
      join("reports in the owner's QA ", 'folder')
    ],
    ['a batch of a private triage', join('see LO', 'TE-12')],
    ['a branch named after a batch', join('PR of branch `fix/web-lo', 'te4-small`')],
    ['the id of a private session', join('relayed by session [a1b', '2c3]')],
    ['a home path after a compiler flag', join('-I/Us', 'ers/someone/include')],
    ['a home path after an escaped line break', join('x\\n/Us', 'ers/someone/x')],
    ['a Windows home seen from Linux', join('/mnt/c/Us', 'ers/someone/x')],
    ['a Windows home path in lower case', join('c:\\us', 'ers\\someone\\x')],
    ['a home path of a name with an accent', join('/Us', 'ers/Álvaro/x')],
    ['a macOS home in a file URL', join('file:///Us', 'ers/someone/x')],
    ['a macOS home after a file and a colon', join('a.ts:/Us', 'ers/someone/x')],
    ['a macOS home in parentheses', join('(/Us', 'ers/someone/x)')],
    ['a macOS home in quotes', join('"/Us', 'ers/someone"')],
    ['a Linux home in a file URL', join('file:///ho', 'me/someone/x')],
    ['a Linux home after a colon', join('PATH=/bin:/ho', 'me/someone/bin')],
    ['a Linux home after a compiler flag', join('-L/ho', 'me/someone/lib')],
    ['a Linux home after an escaped line break', join('x\\n/ho', 'me/someone')],
    ['a private folder with an underscore', join('in q', 'a_reportes/x')],
    ['a batch of three digits', join('see LO', 'TE-100')],
    ['a batch in lower case', join('the lo', 'te-12 fixes')],
    ['a branch with a dash before the number', join('`fix/api-lo', 'te-4`')],
    ['a macOS home after a list of paths', join('PATH=/usr/bin:/Us', 'ers/someone/bin')],
    ['a macOS home after a host', join('host:/Us', 'ers/someone/x')],
    ['a macOS home after a word and a colon', join('texto:/Us', 'ers/someone/x')],
    ['a batch with a letter', join('see LO', 'TE-14b')],
    ['a macOS home after a URL in JSON', join('{"u":"http://x","p":"/Us', 'ers/someone"}')],
    ['a macOS home after a URL and `?`', join('http://x/a?/Us', 'ers/someone')],
    ['a macOS home after a URL and `&`', join('http://x/a&/Us', 'ers/someone')],
    ['a macOS home after a URL and `=`', join('http://x/a=/Us', 'ers/someone')],
    ['a macOS home after a URL and `;`', join('http://x/a;/Us', 'ers/someone')],
    ['a macOS home after a URL and a comma', join('http://x,/Us', 'ers/someone')],
    ['a macOS home after a link tag', join('<a href=http://x>/Us', 'ers/someone')],
    ['a macOS home before a tag', join('http://x</Us', 'ers/someone')],
    ['a Linux home after a library flag', join('-L/ho', 'me/someone/lib')],
    ['a Linux home after an include flag', join('-I/ho', 'me/someone/include')],
    ['a Linux home after an escaped tab', join('x\\t/ho', 'me/someone')],
    ['a user whose name starts as a service user', join('/ho', 'me/node-x')],
    ['another user that starts as a service user', join('/ho', 'me/runner.x')],
    [
      'a local path in the query of a local URL',
      join('http://localhost/open?file=/Us', 'ers/someone')
    ],
    ['a Windows home seen from Linux in lower case', join('/mnt/c/us', 'ers/someone/x')],
    ['a batch written with a space', join('see LO', 'TE 12')],
    ['a macOS home after a URL closed by a double quote', join('http://x"/Us', 'ers/someone')],
    ['a macOS home after a URL closed by a single quote', join("http://x'/Us", 'ers/someone')],
    ['a macOS home after a URL closed by a backtick', join('http://x`/Us', 'ers/someone')],
    [
      'a macOS home after a URL closed by an opening parenthesis',
      join('http://x(/Us', 'ers/someone')
    ],
    [
      'a macOS home after a URL closed by a closing parenthesis',
      join('http://x)/Us', 'ers/someone')
    ],
    ['a Windows home seen from Linux in capitals', join('/mnt/c/US', 'ERS/someone/x')],
    ['a macOS home path', `${HOME}/code/x.ts`],
    ['a Linux home path', join('/ho', 'me/someone/x')],
    ['a Windows home path', join('C:\\Us', 'ers\\someone\\x')],
    ['a file URL of a home path', join('file:///C:/Us', 'ers/someone/x')]
  ])('finds %s', (_label, line) => {
    expect(findPrivateReferences('docs/fake.md', `clean\n${line}\n`)).toEqual([
      expect.objectContaining({ file: 'docs/fake.md', line: 2 })
    ])
  })

  it.each([
    'a private design note of the owner',
    "the owner's notes",
    'GET https://example.com/home/page',
    "router.push('/home')",
    'pilote-1 and lote-1000',
    'el lote 12 del inventario, LOTE 001, SUBLOTE 12',
    join('https://a./ho', 'me/page and https://my-/ho', 'me/page'),
    join('GET https://example.com/Us', 'ers/someone'),
    join('http://localhost:3000/api/Us', 'ers/someone'),
    'WORKDIR /home/node/app and /home/runner/work',
    'the lot number LOTE-001 of a batch',
    'the `~/.claude` directory',
    'QA round 2 found it (UTF-8, SHA-256, AES-256, CRC-32)',
    'HC-101, TRX-90210, REG-889900, Step 7.3, S18 PR 4, F6-3, PR C2b',
    'querySelectorAll of the customer Zoila Lectora, inicio de sesión de la cuenta',
    'the session cookie [abcdef0] and the commit [a1b2c3]'
  ])('lets %s pass', line => {
    expect(findPrivateReferences('docs/fake.md', line)).toEqual([])
  })

  // An applied migration cannot be edited, so one that needs it is excepted by file. A new one is not.
  it('refuses a private reference in a new migration', () => {
    const file = 'libs/core/database/prisma/migrations/99990101000000_fake/migration.sql'
    expect(findPrivateReferences(file, `-- see ${FOLDER}`)).toHaveLength(1)
  })

  it('takes the whole name, so that an exception cannot cover a longer one', () => {
    const [found] = findPrivateReferences('a.md', `${HOME}é/x`)
    expect(found?.match).toBe(`${HOME}é`)
  })

  it('looks at the name of the file too', () => {
    expect(findPrivateReferences(`docs/${FOLDER}/a.md`, '')).toEqual([
      expect.objectContaining({ line: 0 })
    ])
  })

  it('reports a batch with its letter', () => {
    const [found] = findPrivateReferences('a.md', join('LO', 'TE-14b'))
    expect(found?.match).toBe(join('LO', 'TE-14b'))
  })

  it('reports a Windows home seen from Linux once', () => {
    expect(findPrivateReferences('a.md', join('/mnt/c/Us', 'ers/someone'))).toHaveLength(1)
  })

  it('reports a Windows home once', () => {
    expect(findPrivateReferences('a.md', join('C:/Us', 'ers/someone'))).toHaveLength(1)
  })

  it('reports every match of a line', () => {
    expect(findPrivateReferences('a.md', `${FOLDER} and ${HOME}`)).toHaveLength(2)
  })
})

describe('checkPublicText', () => {
  const exception = { file: 'a.spec.ts', match: HOME, reason: 'a sample path' }

  it('passes a clean tree', () => {
    expect(checkPublicText([{ file: 'a.md', text: 'clean' }], [])).toEqual({
      findings: [],
      staleExceptions: []
    })
  })

  it('lets the excepted match of the excepted file pass', () => {
    expect(checkPublicText([{ file: 'a.spec.ts', text: `${HOME}/x` }], [exception])).toEqual({
      findings: [],
      staleExceptions: []
    })
  })

  it.each([
    ['in another file', 'b.spec.ts', HOME],
    ['for another person', 'a.spec.ts', `${HOME}else`]
  ])('does not stretch an exception %s', (_label, file, text) => {
    const result = checkPublicText([{ file, text }], [exception])
    expect(result.findings).toHaveLength(1)
    expect(result.staleExceptions).toEqual([exception])
  })

  it('reports an exception that no longer matches anything', () => {
    expect(checkPublicText([{ file: 'a.spec.ts', text: 'clean' }], [exception])).toEqual({
      findings: [],
      staleExceptions: [exception]
    })
  })
})
