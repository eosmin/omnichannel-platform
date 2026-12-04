// The gate and the publication of a release (.github/workflows/release-images.yml). Node runs this file by itself, with no
// install: the job that may write packages runs no code of a third party. So it imports `node:` modules only and uses only
// syntax Node can strip (no enum, no namespace, no parameter property).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

export const RELEASE_APPS = ['api', 'worker', 'web', 'ops', 'caddy'] as const

export type ReleaseApp = (typeof RELEASE_APPS)[number]

const REGISTRY = 'ghcr.io'
const VERSION_PART = '(0|[1-9][0-9]{0,5})'
const RELEASE_TAG = new RegExp(`^v${VERSION_PART}\\.${VERSION_PART}\\.${VERSION_PART}$`)
const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
].join(', ')

export function releaseTagProblem(tag: string): string | undefined {
  // `$` of a JavaScript pattern without the m flag is the end of the text, so a trailing newline does not pass
  return RELEASE_TAG.test(tag) ? undefined : `the tag ${JSON.stringify(tag)} is not vX.Y.Z`
}

export interface WorkflowRun {
  head_sha: string
  head_branch: string
  event: string
  status: string
  conclusion: string | null
  run_number: number
}

// The newest run of CI for the push of this very commit to main must have succeeded
export function ciRunProblem(runs: readonly WorkflowRun[], sha: string): string | undefined {
  const newest = runs
    .filter(run => run.head_sha === sha && run.head_branch === 'main' && run.event === 'push')
    .sort((a, b) => b.run_number - a.run_number)[0]
  if (newest === undefined) return `CI never ran for the push of ${sha} to main`
  if (newest.status !== 'completed' || newest.conclusion !== 'success') {
    return `CI of ${sha} on main is ${newest.status} / ${newest.conclusion ?? 'no conclusion'}, not a success`
  }
  return undefined
}

const WEB_ADDRESSES: Record<string, readonly string[]> = {
  RELEASE_API_URL: ['https:'],
  RELEASE_WS_URL: ['https:', 'wss:'],
  RELEASE_STORAGE_URL: ['https:'],
  RELEASE_WIDGET_SCRIPT_URL: ['https:']
}

function addressProblem(value: string, protocols: readonly string[]): string | undefined {
  // Checked on the raw text: the URL parser drops newlines, and each line of the build arguments is one argument
  if (/\s/.test(value)) return 'holds a blank or a new line'
  if (!URL.canParse(value)) return 'is not an address'
  const url = new URL(value)
  if (!protocols.includes(url.protocol)) return `must start with ${protocols.join(' or ')}`
  if (url.username !== '' || url.password !== '') return 'holds credentials, and it is public'
  if (/(^|\.)example\.(com|net|org)$/.test(url.hostname)) return 'is a placeholder'
  return undefined
}

// The NEXT_PUBLIC_* of the web image are written into the bundle, so they come from variables of the repository: public values
export function webSettingProblems(env: Record<string, string | undefined>): string[] {
  const problems: string[] = []
  for (const [name, protocols] of Object.entries(WEB_ADDRESSES)) {
    const value = env[name] ?? ''
    const problem = value === '' ? 'is not set' : addressProblem(value, protocols)
    if (problem !== undefined) problems.push(`the repository variable ${name} ${problem}`)
  }
  const key = env['RELEASE_VAPID_PUBLIC_KEY'] ?? ''
  // The same shape the web build asks for (apps/web/lib/env-schema.ts): an uncompressed public point, never the private key
  if (key !== '' && !/^B[\w-]{86}$/.test(key)) {
    problems.push('the repository variable RELEASE_VAPID_PUBLIC_KEY is not a web push public key')
  }
  return problems
}

export function imageName(repository: string, app: ReleaseApp): string {
  return `${repository.toLowerCase()}-${app}`
}

// The digest of the configuration of the one image of a `docker save`, read from its manifest.json: it names the image the
// same way whatever store the daemon of the runner uses
export function configDigestOfSavedImage(manifest: string): string {
  const entries = JSON.parse(manifest) as { Config?: string }[]
  const hex = /(?:^|\/)([0-9a-f]{64})(?:\.json)?$/.exec(entries[0]?.Config ?? '')?.[1]
  if (entries.length !== 1 || hex === undefined) {
    throw new Error('the saved image does not name one configuration')
  }
  return `sha256:${hex}`
}

// In pieces: an archive is hundreds of megabytes. The same text `sha256sum` writes in the build job
export function fileSha256(path: string): string {
  const hash = createHash('sha256')
  const piece = Buffer.alloc(1024 * 1024)
  const file = openSync(path, 'r')
  try {
    for (let read = readSync(file, piece); read > 0; read = readSync(file, piece)) {
      hash.update(piece.subarray(0, read))
    }
  } finally {
    closeSync(file)
  }
  return hash.digest('hex')
}

export interface RegistryAccess {
  fetch: typeof fetch
  actor: string
  token: string
}

export type RemoteState = 'absent' | 'same' | 'different'

// Anything the registry does not say clearly is an error: a published version is never replaced by a guess
export async function remoteState(
  access: RegistryAccess,
  name: string,
  tag: string,
  digest: string
): Promise<RemoteState> {
  const basic = Buffer.from(`${access.actor}:${access.token}`).toString('base64')
  const login = await access.fetch(
    `https://${REGISTRY}/token?service=${REGISTRY}&scope=repository:${name}:pull,push`,
    { headers: { authorization: `Basic ${basic}` } }
  )
  if (!login.ok) throw new Error(`the registry answered ${login.status} to the login for ${name}`)
  const { token } = (await login.json()) as { token?: string }
  if (!token) throw new Error(`the registry gave no token for ${name}`)
  const found = await access.fetch(`https://${REGISTRY}/v2/${name}/manifests/${tag}`, {
    headers: { authorization: `Bearer ${token}`, accept: MANIFEST_TYPES }
  })
  if (found.status === 404) return 'absent'
  if (found.status !== 200) {
    throw new Error(`the registry answered ${found.status} for ${name}:${tag}`)
  }
  const manifest = (await found.json()) as { config?: { digest?: string } }
  return manifest.config?.digest === digest ? 'same' : 'different'
}

export interface PublishDeps extends RegistryAccess {
  archiveSha256: (archive: string) => string
  savedManifest: (archive: string) => string
  docker: (args: string[]) => void
}

export interface PublishRequest {
  repository: string
  tag: string
  directory: string
  // The SHA-256 the build job gave for each archive it wrote
  built: Partial<Record<ReleaseApp, string>>
}

// Every archive is the one its build wrote, and every version is looked up before the first push: one that exists with another content stops the whole release. A second run
// of the same release (a push that failed half way) finds its own images and leaves them
export async function publishImages(deps: PublishDeps, request: PublishRequest): Promise<void> {
  const problem = releaseTagProblem(request.tag)
  if (problem !== undefined) throw new Error(problem)
  const pending: { app: ReleaseApp; archive: string; reference: string }[] = []
  for (const app of RELEASE_APPS) {
    const archive = `${request.directory}/${app}.tar.gz`
    const built = request.built[app]
    if (!built || deps.archiveSha256(archive) !== built) {
      throw new Error(`${archive} is not the archive its build wrote: nothing was pushed`)
    }
  }
  for (const app of RELEASE_APPS) {
    const name = imageName(request.repository, app)
    const archive = `${request.directory}/${app}.tar.gz`
    const digest = configDigestOfSavedImage(deps.savedManifest(archive))
    const state = await remoteState(deps, name, request.tag, digest)
    const reference = `${REGISTRY}/${name}:${request.tag}`
    if (state === 'different') {
      throw new Error(`${reference} already exists with another content: nothing was pushed`)
    }
    if (state === 'absent') pending.push({ app, archive, reference })
  }
  for (const { app, archive, reference } of pending) {
    // The image that was started and scanned, byte for byte: loaded from its archive, never built again
    deps.docker(['load', '--input', archive])
    deps.docker(['tag', `platform-${app}:release`, reference])
    deps.docker(['push', reference])
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

export interface VerifyDeps {
  fetch: typeof fetch
  git: (args: string[]) => void
}

// The gate: nothing is built unless the tag is a version, the web addresses are set, the commit is part of main and CI of its
// push to main succeeded
export async function verifyRelease(deps: VerifyDeps, env: NodeJS.ProcessEnv): Promise<string> {
  const tag = required(env, 'RELEASE_TAG')
  const sha = required(env, 'GITHUB_SHA')
  const problems = [releaseTagProblem(tag), ...webSettingProblems(env)].filter(
    problem => problem !== undefined
  )
  if (problems.length > 0) throw new Error(problems.join('\n'))
  // Throws when the commit of the tag is not part of main
  deps.git(['merge-base', '--is-ancestor', sha, 'origin/main'])
  const runs = await deps.fetch(
    `https://api.github.com/repos/${required(env, 'GITHUB_REPOSITORY')}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=100`,
    {
      headers: {
        authorization: `Bearer ${required(env, 'GH_TOKEN')}`,
        accept: 'application/vnd.github+json'
      }
    }
  )
  if (!runs.ok) throw new Error(`GitHub answered ${runs.status} for the runs of CI`)
  const { workflow_runs } = (await runs.json()) as { workflow_runs: WorkflowRun[] }
  const problem = ciRunProblem(workflow_runs, sha)
  if (problem !== undefined) throw new Error(problem)
  return `${tag} is ${sha}, on main with a green CI`
}

async function verify(env: NodeJS.ProcessEnv): Promise<void> {
  const git = (args: string[]): void => {
    execFileSync('git', args, { stdio: 'inherit' })
  }
  process.stdout.write(`${await verifyRelease({ fetch, git }, env)}\n`)
}

async function publish(env: NodeJS.ProcessEnv): Promise<void> {
  await publishImages(
    {
      fetch,
      actor: required(env, 'GITHUB_ACTOR'),
      token: required(env, 'GH_TOKEN'),
      archiveSha256: fileSha256,
      savedManifest: archive =>
        execFileSync('tar', ['-xOzf', archive, 'manifest.json'], { encoding: 'utf8' }),
      docker: args => {
        execFileSync('docker', args, { stdio: 'inherit' })
      }
    },
    {
      repository: required(env, 'GITHUB_REPOSITORY'),
      tag: required(env, 'RELEASE_TAG'),
      directory: required(env, 'IMAGES_DIRECTORY'),
      built: Object.fromEntries(
        RELEASE_APPS.map(app => [app, required(env, `ARCHIVE_SHA256_${app.toUpperCase()}`)])
      )
    }
  )
}

// Run as a command only when Node was given this file: the spec imports it
if (process.argv[1]?.endsWith('/scripts/lib/release.ts')) {
  const command =
    process.argv[2] === 'publish' ? publish : process.argv[2] === 'verify' ? verify : undefined
  if (command === undefined) {
    process.stderr.write('usage: release.ts verify | publish\n')
    process.exitCode = 64
  } else {
    command(process.env).catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
  }
}
