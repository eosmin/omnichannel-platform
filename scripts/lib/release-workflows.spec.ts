import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { RELEASE_APPS } from './release'

// The rules of the publication of images that no other check would miss if a change dropped them (Step 7.5)
const root = resolve(__dirname, '../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')
const workflows = readdirSync(resolve(root, '.github/workflows')).map(
  name => [name, read(`.github/workflows/${name}`)] as const
)
const release = read('.github/workflows/release-images.yml')
const build = read('.github/workflows/build-images.yml')
const weekly = read('.github/workflows/images-weekly.yml')

// The text of one block that starts at `header` and ends before the next line indented as little as it
const block = (text: string, header: string): string => {
  const lines = text.split('\n')
  const start = lines.indexOf(header)
  expect(start).toBeGreaterThanOrEqual(0)
  const indent = header.length - header.trimStart().length
  const end = lines.findIndex(
    (line, index) =>
      index > start && line.trim() !== '' && line.length - line.trimStart().length <= indent
  )
  return lines.slice(start, end === -1 ? undefined : end).join('\n')
}

// The text of every command a workflow runs: the line of `run:` or, for a block, the lines indented under it
const runBodies = (text: string): string[] => {
  const lines = text.split('\n')
  return lines.flatMap((line, index) => {
    const found = /^(\s*(?:- )?)run:\s*(.*)$/.exec(line)
    if (found === null) return []
    const [, lead = '', inline = ''] = found
    if (!/^[|>]/.test(inline)) return [inline]
    const rest = lines.slice(index + 1)
    const end = rest.findIndex(
      next => next.trim() !== '' && next.length - next.trimStart().length <= lead.length
    )
    return [rest.slice(0, end === -1 ? undefined : end).join('\n')]
  })
}

// One step of a job: from its dash to the next step
const step = (text: string, name: string): string => block(text, `      - name: ${name}`)

const withoutComments = (text: string): string => text.replace(/^\s*#.*$/gm, '')

describe('release-images', () => {
  it('runs only on a pushed tag', () => {
    expect(withoutComments(block(release, 'on:')).trim()).toBe("on:\n  push:\n    tags: ['v*']")
  })

  it('gives packages: write to the publish job alone, in the whole repository', () => {
    const writers = workflows.filter(([, text]) => /packages:\s*write|write-all/.test(text))

    expect(writers.map(([name]) => name)).toEqual(['release-images.yml'])
    expect(release.match(/packages:\s*write/g)).toHaveLength(1)
    expect(block(release, '  publish:')).toMatch(/packages:\s*write/)
  })

  it('verifies the tag before it builds, and publishes only after every image passed', () => {
    expect(block(release, '  build:')).toContain('needs: verify')
    expect(block(release, '  publish:')).toContain('needs: build')
    expect(release).not.toMatch(/\bif:.*(always|failure|cancelled)\(\)/)
  })

  it('builds and installs nothing in the job that may write', () => {
    const publish = block(release, '  publish:')

    expect(publish).not.toMatch(/pnpm|npm |build-push-action|docker build/)
  })

  it('never writes the name of a tag, a variable or an input into a command', () => {
    for (const text of [release, build]) {
      const commands = runBodies(text)
      expect(commands.length).toBeGreaterThan(0)
      for (const command of commands) {
        expect(command).not.toMatch(/\$\{\{\s*(github\.(ref|head_ref|event)|vars\.|inputs\.)/)
      }
    }
  })

  it('runs the gate and the publication, and lets no step fail quietly', () => {
    expect(runBodies(release)).toEqual([
      'node scripts/lib/release.ts verify',
      'node scripts/lib/release.ts publish'
    ])
    expect(withoutComments(release)).not.toMatch(/continue-on-error|^\s+if:/m)
  })
})

describe('the build of the images', () => {
  it('reads no cache and starts from the base as the registry serves it', () => {
    expect(build).toContain('no-cache: true')
    expect(build).toContain('pull: true')
    expect(withoutComments(build)).not.toMatch(/cache-from|cache-to|actions\/cache|cache: pnpm/)
  })

  it('builds the images the release publishes', () => {
    const apps = [...build.matchAll(/^ {10}- app: (\S+)$/gm)].map(match => match[1])

    expect(apps).toEqual([...RELEASE_APPS])
  })

  it('saves each image before anything is installed, and then starts and scans it', () => {
    const built = build.indexOf('docker/build-push-action')
    const save = build.indexOf('docker save')
    const upload = build.indexOf('actions/upload-artifact')
    const install = build.indexOf('pnpm')
    const smoke = build.indexOf('run: scripts/ci/smoke-image.sh')
    const scan = build.indexOf('aquasecurity/trivy-action')

    expect(built).toBeGreaterThan(0)
    expect(save).toBeGreaterThan(built)
    expect(upload).toBeGreaterThan(save)
    expect(install).toBeGreaterThan(upload)
    expect(smoke).toBeGreaterThan(install)
    expect(scan).toBeGreaterThan(smoke)
    // A failed start or scan fails the job, and publish needs the job
    expect(build).not.toContain('continue-on-error')
    expect(build).not.toMatch(/smoke-image\.sh.*\|\|/)
  })

  it('fails on a start or a scan that fails, for every image', () => {
    const smoke = step(build, 'The ${{ matrix.app }} image starts and answers')
    const scan = step(build, 'Scan the ${{ matrix.app }} image')

    expect(smoke).toContain('scripts/ci/smoke-image.sh')
    expect(scan).toContain('severity: CRITICAL,HIGH')
    expect(scan).toContain("exit-code: '1'")
    expect(scan).toContain('image-ref: platform-${{ matrix.app }}:release')
    expect(`${smoke}\n${scan}`).not.toMatch(/^\s+if:/m)
  })

  it('lets a job that runs again replace the archive it had already uploaded', () => {
    const upload = step(build, 'Keep the archive for publish')

    expect(upload).toMatch(/uses: actions\/upload-artifact@[0-9a-f]{40}/)
    expect(upload).toContain('overwrite: true')
  })

  it('sums the archive it wrote under the name of the app', () => {
    const save = step(build, 'Save the image as it was built')

    expect(save).toContain('id: save')
    expect(save).toContain('sum=$(sha256sum "$RUNNER_TEMP/$APP.tar.gz" | cut -d \' \' -f 1)')
    expect(save).toContain('echo "$APP=$sum" >> "$GITHUB_OUTPUT"')
  })

  it('hands the sum of each archive to publish as an output of the job, taken before anything is installed', () => {
    expect(build.indexOf('sha256sum')).toBeGreaterThan(build.indexOf('docker save'))
    expect(build.indexOf('sha256sum')).toBeLessThan(build.indexOf('pnpm'))
    const publish = block(release, '  publish:')
    for (const app of RELEASE_APPS) {
      expect(build).toContain(`      ${app}: \${{ steps.save.outputs.${app} }}`)
      expect(build).toContain(`value: \${{ jobs.image.outputs.${app} }}`)
      expect(publish).toContain(
        `ARCHIVE_SHA256_${app.toUpperCase()}: \${{ needs.build.outputs.${app} }}`
      )
    }
  })

  it.each([
    ['build-images', build],
    ['images-weekly', weekly]
  ])('%s cannot publish', (_name, text) => {
    expect(withoutComments(text)).not.toMatch(/packages:|docker push|push: true|login-action/)
  })

  it('pins every action by commit', () => {
    for (const text of [release, build, weekly]) {
      for (const [, action] of text.matchAll(/uses: (\S+)/g)) {
        expect(action).toMatch(/^(\.\/\.github\/|[^@]+@[0-9a-f]{40}$)/)
      }
    }
  })
})

describe('the base images', () => {
  const dockerfiles = execFileSync('git', ['ls-files', '*Dockerfile'], {
    cwd: root,
    encoding: 'utf8'
  })
    .split('\n')
    .filter(file => file !== '')
  const pins = dockerfiles
    .flatMap(file => [...read(file).matchAll(/^ARG [A-Z_]*IMAGE=(\S+)$/gm)])
    .map(match => match[1] ?? '')

  it('are pinned by digest, with one digest for each tag', () => {
    expect(dockerfiles).toEqual(
      expect.arrayContaining(['apps/web/Dockerfile', 'docker/node-service.Dockerfile'])
    )
    expect(pins.length).toBeGreaterThanOrEqual(5)
    const byTag = new Map<string, Set<string>>()
    for (const pin of pins) {
      expect(pin).toMatch(/^[^@]+@sha256:[0-9a-f]{64}$/)
      const [tag = '', digest = ''] = pin.split('@')
      byTag.set(tag, (byTag.get(tag) ?? new Set()).add(digest))
    }
    for (const digests of byTag.values()) expect(digests.size).toBe(1)
  })

  it('are the only images a stage starts from', () => {
    for (const file of dockerfiles) {
      const text = read(file)
      const stages = [...text.matchAll(/^FROM \S+ AS (\S+)$/gm)].map(match => match[1])
      for (const [, from = ''] of text.matchAll(/^FROM (\S+)/gm)) {
        const known =
          /^\$\{[A-Z_]*IMAGE\}$/.test(from) ||
          stages.includes(from) ||
          /^[a-z]+-\$\{APP\}$/.test(from)
        expect([file, from, known]).toEqual([file, from, true])
      }
    }
  })

  it('are all read by the weekly watch', () => {
    for (const file of dockerfiles) {
      expect(file).toMatch(/^(docker\/[^/]+\.Dockerfile|apps\/web\/Dockerfile)$/)
    }
    expect(weekly).toContain('docker/*.Dockerfile apps/web/Dockerfile')
  })

  it('keeps keys and certificates out of the build context', () => {
    const ignored = read('.dockerignore').split('\n')

    for (const pattern of [
      '**/*.pem',
      '**/*.key',
      '**/*.crt',
      '**/*.p12',
      '**/.env',
      '**/.npmrc'
    ]) {
      expect(ignored).toContain(pattern)
    }
  })
})
