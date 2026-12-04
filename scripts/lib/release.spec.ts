import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  ciRunProblem,
  configDigestOfSavedImage,
  fileSha256,
  imageName,
  publishImages,
  RELEASE_APPS,
  releaseTagProblem,
  remoteState,
  verifyRelease,
  webSettingProblems,
  type PublishDeps,
  type ReleaseApp,
  type WorkflowRun
} from './release'

const SHA = 'a'.repeat(40)
const DIGEST = `sha256:${'1'.repeat(64)}`
const OTHER = `sha256:${'2'.repeat(64)}`

describe('releaseTagProblem', () => {
  it.each(['v0.1.0', 'v1.0.0', 'v10.20.30'])('accepts %s', tag => {
    expect(releaseTagProblem(tag)).toBeUndefined()
  })

  it.each([
    '',
    '1.0.0',
    'v1.0',
    'v1.0.0-rc.1',
    'v01.0.0',
    'v1.0.0 ',
    'v1.0.0\n',
    'v1.0.0;id',
    'v$(id).0.0',
    'latest'
  ])('refuses %j', tag => {
    expect(releaseTagProblem(tag)).toContain('vX.Y.Z')
  })
})

describe('ciRunProblem', () => {
  const run = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
    head_sha: SHA,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_number: 1,
    ...over
  })

  it('accepts a successful run of the push of that commit to main', () => {
    expect(ciRunProblem([run()], SHA)).toBeUndefined()
  })

  it.each<[string, WorkflowRun[]]>([
    ['no run at all', []],
    ['another commit', [run({ head_sha: 'b'.repeat(40) })]],
    ['a pull request run', [run({ event: 'pull_request' })]],
    ['another branch', [run({ head_branch: 'feat/x' })]],
    ['a failed run', [run({ conclusion: 'failure' })]],
    ['a cancelled run', [run({ conclusion: 'cancelled' })]],
    ['a run still going', [run({ status: 'in_progress', conclusion: null })]],
    [
      'an older success under a newer failure',
      [run(), run({ run_number: 2, conclusion: 'failure' })]
    ]
  ])('refuses %s', (_name, runs) => {
    expect(ciRunProblem(runs, SHA)).toBeDefined()
  })

  it('takes the newest run whatever the order', () => {
    expect(
      ciRunProblem([run({ run_number: 2 }), run({ conclusion: 'failure' })], SHA)
    ).toBeUndefined()
  })
})

describe('webSettingProblems', () => {
  const good = {
    RELEASE_API_URL: 'https://api.shop.test',
    RELEASE_WS_URL: 'wss://api.shop.test',
    RELEASE_STORAGE_URL: 'https://files.shop.test',
    RELEASE_WIDGET_SCRIPT_URL: 'https://cdn.shop.test/widget.js'
  }

  it('accepts the four addresses, with or without a web push key', () => {
    expect(webSettingProblems(good)).toEqual([])
    const key = `B${'a_-'.repeat(28)}aa`
    expect(webSettingProblems({ ...good, RELEASE_VAPID_PUBLIC_KEY: key })).toEqual([])
    expect(webSettingProblems({ ...good, RELEASE_VAPID_PUBLIC_KEY: '' })).toEqual([])
  })

  it.each<[string, string, string | undefined]>([
    ['a missing address', 'RELEASE_API_URL', undefined],
    ['an empty address', 'RELEASE_STORAGE_URL', ''],
    ['plain http', 'RELEASE_API_URL', 'http://api.shop.test'],
    ['a placeholder domain', 'RELEASE_API_URL', 'https://api.example.com'],
    ['credentials in the address', 'RELEASE_STORAGE_URL', 'https://user:pw@files.shop.test'],
    ['a second build argument', 'RELEASE_API_URL', 'https://api.shop.test\nAPP=x'],
    ['a space', 'RELEASE_WIDGET_SCRIPT_URL', 'https://cdn.shop.test/widget.js x'],
    ['not an address', 'RELEASE_WS_URL', 'api'],
    ['a key with other characters', 'RELEASE_VAPID_PUBLIC_KEY', 'abc\nAPP=x'],
    ['a truncated key', 'RELEASE_VAPID_PUBLIC_KEY', `B${'a'.repeat(40)}`],
    ['a private key in its place', 'RELEASE_VAPID_PUBLIC_KEY', 'a'.repeat(43)]
  ])('refuses %s', (_name, key, value) => {
    const problems = webSettingProblems({ ...good, [key]: value })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(key)
  })
})

describe('imageName', () => {
  it('is lower case and carries the app', () => {
    expect(imageName('Some-Owner/Some-Repo', 'api')).toBe('some-owner/some-repo-api')
  })
})

describe('configDigestOfSavedImage', () => {
  it.each([`blobs/sha256/${'1'.repeat(64)}`, `${'1'.repeat(64)}.json`])('reads %s', config => {
    expect(configDigestOfSavedImage(JSON.stringify([{ Config: config }]))).toBe(DIGEST)
  })

  const two = JSON.stringify([
    { Config: `${'1'.repeat(64)}.json` },
    { Config: `${'2'.repeat(64)}.json` }
  ])

  it.each(['[]', '[{}]', '[{"Config":"x"}]', two])('refuses %s', manifest => {
    expect(() => configDigestOfSavedImage(manifest)).toThrow()
  })
})

describe('fileSha256', () => {
  it('is the sum of the whole file, also past the first piece', () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-'))
    try {
      const path = join(directory, 'image.tar.gz')
      const bytes = randomBytes(2 * 1024 * 1024 + 7)
      writeFileSync(path, bytes)

      expect(fileSha256(path)).toBe(createHash('sha256').update(bytes).digest('hex'))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

const answer = (status: number, body: unknown = {}): Response =>
  new Response(JSON.stringify(body), { status })

// The code calls fetch with a text address only
const fakeFetch = (reply: (url: string) => Response) => {
  const mock = jest.fn((url: string, _init?: RequestInit) => Promise.resolve(reply(url).clone()))
  return mock as unknown as typeof fetch
}

const registry = (manifest: Response, token: Response = answer(200, { token: 't' })) =>
  fakeFetch(url => (url.includes('/token') ? token : manifest))

describe('remoteState', () => {
  const ask = (fetcher: typeof fetch) =>
    remoteState({ fetch: fetcher, actor: 'a', token: 'x' }, 'o/r-api', 'v1.0.0', DIGEST)

  it('asks for that very version, with the login of that package and every kind of manifest', async () => {
    const fetcher = registry(answer(404))

    await ask(fetcher)

    expect(jest.mocked(fetcher).mock.calls).toEqual([
      [
        'https://ghcr.io/token?service=ghcr.io&scope=repository:o/r-api:pull,push',
        { headers: { authorization: `Basic ${Buffer.from('a:x').toString('base64')}` } }
      ],
      [
        'https://ghcr.io/v2/o/r-api/manifests/v1.0.0',
        {
          headers: {
            authorization: 'Bearer t',
            accept: [
              'application/vnd.oci.image.manifest.v1+json',
              'application/vnd.docker.distribution.manifest.v2+json',
              'application/vnd.oci.image.index.v1+json',
              'application/vnd.docker.distribution.manifest.list.v2+json'
            ].join(', ')
          }
        }
      ]
    ])
  })

  it('says absent only on a 404', async () => {
    await expect(ask(registry(answer(404)))).resolves.toBe('absent')
  })

  it('says same when the registry holds this very image', async () => {
    await expect(ask(registry(answer(200, { config: { digest: DIGEST } })))).resolves.toBe('same')
  })

  it.each<[string, unknown]>([
    ['another image', { config: { digest: OTHER } }],
    ['a list of images', { manifests: [] }]
  ])('says different for %s', async (_name, body) => {
    await expect(ask(registry(answer(200, body)))).resolves.toBe('different')
  })

  it.each([401, 403, 429, 500])('fails closed when the manifest answers %i', async status => {
    await expect(ask(registry(answer(status)))).rejects.toThrow(String(status))
  })

  it('fails closed when the registry gives no token', async () => {
    await expect(ask(registry(answer(404), answer(403)))).rejects.toThrow('403')
    await expect(ask(registry(answer(404), answer(200, {})))).rejects.toThrow('token')
  })
})

const hexOf = (app: ReleaseApp): string => String(RELEASE_APPS.indexOf(app) + 1).repeat(64)
const held = (app: ReleaseApp): Response =>
  answer(200, { config: { digest: `sha256:${hexOf(app)}` } })

// What the build job said it wrote, before anything was installed there
const sumOf = (archive: string): string => `sum of ${archive}`

describe('publishImages', () => {
  const deps = (states: Record<string, Response>) => {
    const ran: string[] = []
    const value: PublishDeps = {
      actor: 'a',
      token: 'x',
      fetch: fakeFetch(url => {
        if (url.includes('/token')) return answer(200, { token: 't' })
        const app = Object.keys(states).find(name => url.includes(`r-${name}/`))
        return states[app ?? ''] ?? answer(404)
      }),
      // Each archive holds its own image
      savedManifest: archive => {
        const app = /([a-z]+)\.tar\.gz$/.exec(archive)?.[1] as ReleaseApp
        return JSON.stringify([{ Config: `${hexOf(app)}.json` }])
      },
      archiveSha256: archive => sumOf(archive),
      docker: args => {
        ran.push(args.join(' '))
      }
    }
    return { value, ran }
  }
  const request = {
    repository: 'O/R',
    tag: 'v1.0.0',
    directory: '/images',
    built: Object.fromEntries(RELEASE_APPS.map(app => [app, sumOf(`/images/${app}.tar.gz`)]))
  }

  it('loads, tags and pushes every image that is not there, each under its own name', async () => {
    const { value, ran } = deps({})

    await publishImages(value, request)

    expect(ran).toEqual(
      ['api', 'worker', 'web', 'ops', 'caddy'].flatMap(app => [
        `load --input /images/${app}.tar.gz`,
        `tag platform-${app}:release ghcr.io/o/r-${app}:v1.0.0`,
        `push ghcr.io/o/r-${app}:v1.0.0`
      ])
    )
  })

  it('leaves the images that are already there as they are, and pushes the rest', async () => {
    const { value, ran } = deps({ api: held('api'), web: held('web') })

    await publishImages(value, request)

    expect(ran.filter(line => line.startsWith('push'))).toEqual([
      'push ghcr.io/o/r-worker:v1.0.0',
      'push ghcr.io/o/r-ops:v1.0.0',
      'push ghcr.io/o/r-caddy:v1.0.0'
    ])
    expect(ran.join('\n')).not.toMatch(/r-api|r-web/)
  })

  it('pushes nothing when any version exists with another content', async () => {
    const { value, ran } = deps({ ops: answer(200, { config: { digest: OTHER } }) })

    await expect(publishImages(value, request)).rejects.toThrow('r-ops:v1.0.0')
    expect(ran).toEqual([])
  })

  it.each<[string, string | undefined]>([
    ['was replaced after the build', 'sum of other bytes'],
    ['has no sum from the build', undefined],
    ['has an empty sum from the build', '']
  ])('pushes nothing when an archive %s', async (_name, sum) => {
    const { value, ran } = deps({})
    const built = { ...request.built, ops: sum }

    await expect(publishImages(value, { ...request, built })).rejects.toThrow('ops.tar.gz')
    expect(value.fetch).not.toHaveBeenCalled()
    expect(ran).toEqual([])
  })

  it('refuses a tag that is not a version before it asks anything', async () => {
    const { value, ran } = deps({})

    await expect(publishImages(value, { ...request, tag: 'latest' })).rejects.toThrow('vX.Y.Z')
    expect(value.fetch).not.toHaveBeenCalled()
    expect(ran).toEqual([])
  })
})

describe('verifyRelease', () => {
  const env = {
    RELEASE_TAG: 'v1.0.0',
    GITHUB_SHA: SHA,
    GITHUB_REPOSITORY: 'o/r',
    GH_TOKEN: 'x',
    RELEASE_API_URL: 'https://api.shop.test',
    RELEASE_WS_URL: 'https://api.shop.test',
    RELEASE_STORAGE_URL: 'https://files.shop.test',
    RELEASE_WIDGET_SCRIPT_URL: 'https://cdn.shop.test/widget.js'
  }
  const green = {
    head_sha: SHA,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_number: 1
  }
  const deps = (reply: Response = answer(200, { workflow_runs: [green] }), gitFails = false) => {
    const git = jest.fn((_args: string[]) => {
      if (gitFails) throw new Error('not an ancestor')
    })
    return { git, fetch: fakeFetch(() => reply) }
  }

  it('passes a version of a commit of main with a green CI', async () => {
    const value = deps()

    await expect(verifyRelease(value, env)).resolves.toContain('v1.0.0')
    expect(value.git).toHaveBeenCalledWith(['merge-base', '--is-ancestor', SHA, 'origin/main'])
    expect(jest.mocked(value.fetch).mock.calls[0]?.[0]).toBe(
      `https://api.github.com/repos/o/r/actions/workflows/ci.yml/runs?head_sha=${SHA}&event=push&branch=main&per_page=100`
    )
  })

  it('stops at a commit that is not part of main, before it asks for CI', async () => {
    const value = deps(undefined, true)

    await expect(verifyRelease(value, env)).rejects.toThrow('not an ancestor')
    expect(value.fetch).not.toHaveBeenCalled()
  })

  it('names the tag and the settings that are wrong, before anything else', async () => {
    const value = deps()
    const bad = { ...env, RELEASE_TAG: 'v1', RELEASE_API_URL: '' }

    await expect(verifyRelease(value, bad)).rejects.toThrow(/vX\.Y\.Z[\s\S]*RELEASE_API_URL/)
    expect(value.git).not.toHaveBeenCalled()
  })

  it.each<[string, Response, string]>([
    ['CI never ran', answer(200, { workflow_runs: [] }), 'never ran'],
    ['CI failed', answer(200, { workflow_runs: [{ ...green, conclusion: 'failure' }] }), 'failure'],
    ['GitHub does not answer', answer(502), '502']
  ])('refuses when %s', async (_name, reply, message) => {
    await expect(verifyRelease(deps(reply), env)).rejects.toThrow(message)
  })
})

// The release runs this file with Node alone, with no install and no build: Jest would not notice syntax Node cannot strip
describe('the command', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve(__dirname, 'release.ts'), ...args], {
      encoding: 'utf8',
      env: {}
    })

  it('runs under plain Node and asks for a command', () => {
    const result = run()

    expect(result.status).toBe(64)
    expect(result.stderr).toContain('usage')
  })

  it('fails the verification that has nothing to verify', () => {
    const result = run('verify')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('RELEASE_TAG is not set')
  })
})
