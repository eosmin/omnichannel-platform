import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// apt takes a .deb already in its archives folder when the SIZE matches, without reading it: the CI
// restores that folder from a cache, so this script is what stands between the cache and `sudo apt-get install`
const SCRIPT = resolve(__dirname, '../ci-verify-apt-archives.sh')
const NAME = 'ffmpeg_7%3a8.0.1-3ubuntu2_amd64.deb'
const BYTES = 'the real package'

const digest = (algorithm: string, text: string): string =>
  createHash(algorithm).update(text).digest('hex')

const line = (name: string, hash: string): string =>
  `'http://mirror.invalid/pool/${name}' ${name} ${BYTES.length} ${hash}`

describe('ci-verify-apt-archives.sh', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'apt-archives-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const run = (indexLines: string[]): string => {
    const index = join(dir, 'uris.txt')
    writeFileSync(index, `${indexLines.join('\n')}\n`)
    return execFileSync('bash', [SCRIPT, index, dir], { encoding: 'utf8' })
  }
  const put = (name: string, content: string): string => {
    const file = join(dir, name)
    writeFileSync(file, content)
    return file
  }

  it.each(['sha256', 'sha512'])('keeps a package whose %s is the one of the index', algorithm => {
    const file = put(NAME, BYTES)

    const out = run([line(NAME, `${algorithm.toUpperCase()}:${digest(algorithm, BYTES)}`)])

    expect(readFileSync(file, 'utf8')).toBe(BYTES)
    expect(out).toContain('1 reused, 0 discarded')
  })

  it('discards a package with the same size and different bytes', () => {
    const file = put(NAME, BYTES.replace('real', 'evil'))

    const out = run([line(NAME, `SHA256:${digest('sha256', BYTES)}`)])

    expect(existsSync(file)).toBe(false)
    expect(out).toContain('0 reused, 1 discarded')
  })

  it('discards a package the index does not name', () => {
    const file = put('old_1.0_amd64.deb', BYTES)

    run([line(NAME, `SHA256:${digest('sha256', BYTES)}`)])

    expect(existsSync(file)).toBe(false)
  })

  it.each(['MD5Sum', 'SHA1', ''])('discards a package the index only vouches with "%s"', kind => {
    const file = put(NAME, BYTES)

    run([
      line(NAME, kind === '' ? '' : `${kind}:${digest(kind === 'SHA1' ? 'sha1' : 'md5', BYTES)}`)
    ])

    expect(existsSync(file)).toBe(false)
  })

  // Fails closed: whatever stops the check, nothing that was not checked is left for apt to install
  it.each([
    ['lists nothing', ''],
    ['is an apt error', 'E: Unable to locate package ffmpeg\n'],
    ['is missing', null]
  ])('empties the folder, and succeeds, when the index %s', (_, content) => {
    const files = [put(NAME, BYTES), put('lib_1_amd64.deb', BYTES)]
    const index = join(dir, 'uris.txt')
    if (content !== null) writeFileSync(index, content)

    const out = execFileSync('bash', [SCRIPT, index, dir], { encoding: 'utf8' })

    expect(files.filter(file => existsSync(file))).toEqual([])
    expect(out).toContain('0 reused, 2 discarded')
  })

  it('empties the folder, and succeeds, when a package cannot be hashed', () => {
    const good = put(NAME, BYTES)
    // Vouched with the tool that works: a failure still takes it
    const other = put('lib_1_amd64.deb', BYTES)
    const second = line('lib_1_amd64.deb', `SHA512:${digest('sha512', BYTES)}`)
    // A sha256sum that fails, ahead of the real one
    writeFileSync(join(dir, 'sha256sum'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const index = join(dir, 'uris.txt')
    writeFileSync(index, `${line(NAME, `SHA256:${digest('sha256', BYTES)}`)}\n${second}\n`)

    const withFakeFirst = 'PATH="$1:$PATH" exec bash "$2" "$3" "$1"'
    const out = execFileSync('bash', ['-c', withFakeFirst, 'bash', dir, SCRIPT, index], {
      encoding: 'utf8'
    })

    expect(existsSync(good)).toBe(false)
    expect(existsSync(other)).toBe(false)
    expect(out).toContain('0 reused, 2 discarded')
  })

  it.each([
    ['nothing', 'nowhere'],
    ['the right bytes', 'good-copy']
  ])('discards a link, even one that points to %s', (_, target) => {
    writeFileSync(join(dir, 'good-copy'), BYTES)
    const link = join(dir, NAME)
    symlinkSync(join(dir, target), link)

    const out = run([line(NAME, `SHA256:${digest('sha256', BYTES)}`)])

    expect(() => lstatSync(link)).toThrow()
    expect(out).toContain('0 reused, 1 discarded')
  })

  it('discards a directory named as a package, and still checks the rest', () => {
    const folder = join(dir, 'a_1_amd64.deb')
    mkdirSync(folder)
    writeFileSync(join(folder, 'inside'), BYTES)
    const bad = put(NAME, BYTES.replace('real', 'evil'))
    // Sorted after the directory: only a check that went on to the end keeps it
    const good = put('lib_1_amd64.deb', BYTES)

    const out = run([
      line(NAME, `SHA256:${digest('sha256', BYTES)}`),
      line('lib_1_amd64.deb', `SHA256:${digest('sha256', BYTES)}`),
      line('a_1_amd64.deb', `SHA256:${digest('sha256', BYTES)}`)
    ])

    expect(existsSync(folder)).toBe(false)
    expect(existsSync(bad)).toBe(false)
    expect(existsSync(good)).toBe(true)
    expect(out).toContain('1 reused, 2 discarded')
  })

  it('removes links and directories too when there is no index', () => {
    const link = join(dir, NAME)
    symlinkSync(join(dir, 'nowhere'), link)
    mkdirSync(join(dir, 'a_1_amd64.deb'))

    const out = execFileSync('bash', [SCRIPT, join(dir, 'no-index'), dir], { encoding: 'utf8' })

    expect(() => lstatSync(link)).toThrow()
    expect(existsSync(join(dir, 'a_1_amd64.deb'))).toBe(false)
    expect(out).toContain('0 reused, 2 discarded')
  })

  // What `apt-get install --print-uris` prints: it forces md5sum unless a hash is asked for
  // (apt-private/private-install.cc), so the workflow asks for sha256
  it.each([
    ['MD5Sum', 'md5', '0 reused, 1 discarded'],
    ['SHA256', 'sha256', '1 reused, 0 discarded']
  ])('reads a line as apt prints it with %s', (kind, algorithm, expected) => {
    put(NAME, BYTES)
    const printed =
      `'http://azure.archive.ubuntu.com/ubuntu/pool/universe/f/ffmpeg/ffmpeg_8.0.1-3ubuntu2_amd64.deb' ` +
      `${NAME} ${BYTES.length} ${kind}:${digest(algorithm, BYTES)}`

    expect(run([printed])).toContain(expected)
  })

  it('does nothing with an empty folder', () => {
    expect(run([line(NAME, `SHA256:${digest('sha256', BYTES)}`)])).toContain(
      '0 reused, 0 discarded'
    )
  })
})
