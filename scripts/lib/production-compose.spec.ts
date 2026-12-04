import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parse } from 'yaml'

import { metaEnvShape, parseMetaEnv } from '../../libs/channels/meta/src/meta-env'
import { envSchema, parseEnv } from '../../libs/core/platform/config/env-schema'
import { dbRoleEnvSchema, poolerEnvSchema } from '../db-role-env'

// The rules of the production composition that no other check would miss if a change dropped them (Step 7.5-B). The stack itself
// is started by the `production-stack` job of CI (scripts/ci/production-stack.sh); this reads the files
const root = resolve(__dirname, '../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')

interface Service {
  image?: string
  ports?: string[]
  networks?: string[]
  mem_limit?: string
  profiles?: string[]
  env_file?: string[]
  environment?: Record<string, string>
  volumes?: string[]
  cap_add?: string[]
  cap_drop?: string[]
  security_opt?: string[]
  entrypoint?: string[]
  healthcheck?: { test: string[] }
  restart?: string
  privileged?: boolean
  network_mode?: string
}

interface Compose {
  name: string
  services: Record<string, Service>
  networks: Record<string, { internal?: boolean } | null>
}

const composeText = read('deploy/compose.yml')
const compose = parse(composeText, { merge: true }) as Compose
const services = Object.entries(compose.services)
const service = (name: string): Service => {
  const found = compose.services[name]
  if (found === undefined) throw new Error(`no service ${name}`)
  return found
}

const MIB = 1024 * 1024
const bytes = (limit: string): number => {
  const found = /^(\d+)m$/.exec(limit)
  if (found === null) throw new Error(`write the memory limit in m: ${limit}`)
  return Number(found[1]) * MIB
}

// The lines of a template that are not comments: KEY=value
const template = (name: string): Map<string, string> =>
  new Map(
    read(`deploy/env/${name}.env.example`)
      .split('\n')
      .filter(line => line.trim() !== '' && !line.startsWith('#'))
      .map(line => {
        const found = /^([A-Z0-9_]+)=(.*)$/.exec(line)
        if (found === null) throw new Error(`${name}: not KEY=value: ${line}`)
        return [found[1] ?? '', found[2] ?? ''] as const
      })
  )

// The keys a template names, commented ones included
const namedKeys = (name: string): string[] =>
  [...read(`deploy/env/${name}.env.example`).matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gm)].map(
    match => match[1] ?? ''
  )

const envFilesOf = (name: string): string[] =>
  (service(name).env_file ?? []).map(path => {
    const found = /^\$\{SECRETS_DIR:\?[^}]*\}\/([a-z]+)\.env$/.exec(path)
    if (found === null) throw new Error(`${name}: not a file of the secrets directory: ${path}`)
    return found[1] ?? ''
  })

const OWNER_ONLY = [
  'DIRECT_DATABASE_URL',
  'DB_APP_PASSWORD',
  'DB_WORKER_PASSWORD',
  'DB_REPLICA_PASSWORD',
  'POSTGRES_PASSWORD',
  'PGBOUNCER_AUTH_PASSWORD',
  'SEED_OWNER_EMAIL'
]

describe('the production composition', () => {
  it('has the services of the server and no other', () => {
    expect(Object.keys(compose.services).sort()).toEqual(
      [
        'api',
        'caddy',
        'clamav',
        'firmador',
        'ops',
        'ops-bucket',
        'pgbouncer',
        'postgres',
        'redis',
        'web',
        'worker'
      ].sort()
    )
    // Never the name of the stack of a laptop (docker-compose.yml): one `down -v` would erase the other
    expect(compose.name).toBe('platform-production')
  })

  it('publishes a port on the proxy alone, and only https', () => {
    expect(services.filter(([, value]) => value.ports !== undefined).map(([name]) => name)).toEqual(
      ['caddy']
    )
    expect(service('caddy').ports).toEqual(['443:443'])
    for (const [, value] of services) {
      expect(value.network_mode).toBeUndefined()
      expect(value.privileged).toBeUndefined()
    }
    expect(composeText).not.toContain('docker.sock')
  })

  it('keeps every network closed but the published one and the two that call out', () => {
    const open = Object.entries(compose.networks)
      .filter(([, value]) => value?.internal !== true)
      .map(([name]) => name)

    expect(open.sort()).toEqual(['egress', 'public', 'updates'])
  })

  it.each([
    ['caddy', ['frontend', 'public']],
    ['web', ['frontend']],
    ['api', ['data', 'egress', 'frontend', 'scan', 'signer']],
    ['worker', ['data', 'egress', 'scan', 'signer']],
    ['postgres', ['data']],
    ['pgbouncer', ['data']],
    ['redis', ['data']],
    ['clamav', ['scan', 'updates']],
    ['ops', ['data']],
    ['ops-bucket', ['egress']],
    ['firmador', ['signer']]
  ])('puts %s on its networks only', (name, networks) => {
    expect([...(service(name).networks ?? [])].sort()).toEqual(networks)
  })

  it('defines the signing service switched off, never published, with the certificate read only', () => {
    const signer = service('firmador')

    expect(signer.profiles).toEqual(['fiscal'])
    expect(signer.ports).toBeUndefined()
    expect(signer.volumes).toEqual([expect.stringMatching(/\/signer:\/uploads:ro$/)])
    // Nothing points the platform at it until the fiscal step (the env schema refuses it in production)
    expect(composeText).not.toMatch(/^\s+FISCAL_SIGNER_URL:/m)
  })

  it.each(['ops', 'ops-bucket'])('runs %s only by hand', name => {
    expect(service(name).profiles).toEqual(['ops'])
    expect(service(name).restart).toBeUndefined()
  })

  it('takes the images of the platform from the deploy and pins every other by digest', () => {
    const own: Record<string, string> = {
      caddy: 'CADDY_IMAGE',
      web: 'WEB_IMAGE',
      api: 'API_IMAGE',
      worker: 'WORKER_IMAGE',
      ops: 'OPS_IMAGE',
      'ops-bucket': 'OPS_IMAGE'
    }
    for (const [name, value] of services) {
      const variable = own[name]
      if (variable === undefined) {
        expect([name, value.image]).toEqual([
          name,
          expect.stringMatching(/^[^$@]+:[^@]+@sha256:[0-9a-f]{64}$/)
        ])
      } else {
        expect(value.image).toMatch(new RegExp(`^\\$\\{${variable}:\\?[^}]+\\}$`))
      }
    }
  })

  it('runs the versions the laptops and CI run', () => {
    const local = parse(read('docker-compose.yml')) as Compose
    for (const name of ['pgbouncer', 'redis', 'clamav']) {
      expect(service(name).image?.split('@')[0]).toBe(local.services[name]?.image)
    }
    // Same Postgres, on Debian: Step 7.5-D fixes the base of production before any data
    const version = local.services['postgres']?.image?.replace(/-alpine$/, '')
    expect(service('postgres').image?.split('@')[0]).toBe(`${version}-trixie`)
  })

  it('lets the weekly watch see every pinned image', () => {
    expect(read('.github/workflows/images-weekly.yml')).toContain('deploy/compose.yml')
    // The line the watch reads: `image: name:tag@sha256:...` and nothing after it
    const watched = [...composeText.matchAll(/^ +image: ([^$\s]+@sha256:[0-9a-f]{64})$/gm)]

    expect(watched).toHaveLength(5)
  })

  it('limits the memory of every service inside a server of 12 GB', () => {
    for (const [, value] of services) expect(value.mem_limit).toBeDefined()
    // ClamAV asks for 3 GiB at least (docs.clamav.net, "ClamAV in Docker")
    expect(bytes(service('clamav').mem_limit ?? '')).toBeGreaterThanOrEqual(3072 * MIB)
    const lasting = services
      .filter(([name]) => !name.startsWith('ops'))
      .reduce((sum, [, value]) => sum + bytes(value.mem_limit ?? ''), 0)
    // The rest is the agent of Step 7.6 (256 MB) and the operating system
    expect(lasting).toBeLessThanOrEqual(10_624 * MIB)
  })

  it('drops every capability and allows no new privilege', () => {
    for (const [name, value] of services) {
      expect([name, value.cap_drop]).toEqual([name, ['ALL']])
      expect(value.security_opt).toEqual(['no-new-privileges:true'])
    }
    // Only the images whose entrypoint starts as root to own its files and then drops to its user
    expect(
      services.filter(([, value]) => value.cap_add !== undefined).map(([name]) => name)
    ).toEqual(['postgres', 'clamav'])
    for (const name of ['postgres', 'clamav']) {
      expect(service(name).cap_add).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'])
    }
  })

  it('checks the health of every lasting service but the signing one', () => {
    for (const [name, value] of services) {
      if (name.startsWith('ops') || name === 'firmador') continue
      expect([name, value.healthcheck?.test]).toEqual([name, expect.any(Array)])
      expect(value.restart).toBe('unless-stopped')
    }
  })

  it('gives the server of the web app a way to the api that never leaves the server', () => {
    // It signs people in and renews their sessions, and it has no way out: the public address is out of its reach
    expect(service('web').environment).toEqual({ API_INTERNAL_URL: 'http://api:8080' })
    for (const name of ['web', 'api']) expect(service(name).networks).toContain('frontend')
  })

  it('tells the api how many proxies are in front and keeps the queue board off', () => {
    for (const name of ['api', 'worker']) {
      expect(service(name).environment).toMatchObject({
        NODE_ENV: 'production',
        TRUST_PROXY_HOPS: '2',
        BULL_BOARD_ENABLED: 'false',
        QUEUE_PREFIX: 'platform'
      })
    }
  })
})

describe('the secrets of the server', () => {
  it('gives each service its own files and the credential of the owner to none that serves', () => {
    expect(envFilesOf('api')).toEqual(['app', 'api'])
    expect(envFilesOf('worker')).toEqual(['app', 'worker'])
    expect(envFilesOf('ops')).toEqual(['ops'])
    expect(envFilesOf('postgres')).toEqual(['postgres', 'pooler'])
    expect(envFilesOf('pgbouncer')).toEqual(['pooler'])
    expect(envFilesOf('redis')).toEqual(['redis'])
    for (const name of ['caddy', 'web', 'clamav', 'firmador', 'ops-bucket']) {
      expect(envFilesOf(name)).toEqual([])
    }
    for (const file of ['app', 'api', 'worker', 'redis']) {
      for (const owner of OWNER_ONLY) expect(namedKeys(file)).not.toContain(owner)
    }
  })

  it('ships templates with names only: no value of a secret', () => {
    const files = readdirSync(resolve(root, 'deploy/env')).sort()
    expect(files).toEqual(
      ['api', 'app', 'compose', 'ops', 'pooler', 'postgres', 'redis', 'worker'].map(
        name => `${name}.env.example`
      )
    )
    const allowed: Record<string, string> = {
      AWS_REGION: 'us-east-1',
      RLS_CONTEXT: 'false',
      WORKER_RLS_CONTEXT: 'false'
    }
    for (const file of files) {
      for (const [key, value] of template(file.replace('.env.example', ''))) {
        expect([file, key, value]).toEqual([file, key, allowed[key] ?? ''])
      }
    }
  })

  it('ships no value in a commented line either', () => {
    for (const file of readdirSync(resolve(root, 'deploy/env'))) {
      const commented = [...read(`deploy/env/${file}`).matchAll(/^# ?([A-Z][A-Z0-9_]+)=(.*)$/gm)]
      for (const [, key, value] of commented) expect([file, key, value]).toEqual([file, key, ''])
    }
  })

  it('sets the credential of the owner in no environment of the composition', () => {
    for (const [name, value] of services) {
      for (const key of Object.keys(value.environment ?? {})) {
        expect([name, key, OWNER_ONLY.includes(key)]).toEqual([name, key, false])
      }
    }
  })

  it('keeps a filled copy of a template out of git and out of every image', () => {
    expect(read('.gitignore').split('\n')).toContain('deploy/**/*.env')
    expect(read('.dockerignore').split('\n')).toContain('**/*.env')
  })

  it('names only variables that something reads', () => {
    const app = new Set([...Object.keys(envSchema.shape), ...Object.keys(metaEnvShape)])
    for (const file of ['app', 'api', 'worker']) {
      for (const key of namedKeys(file)) expect([key, app.has(key)]).toEqual([key, true])
    }
    const owner = new Set([...Object.keys(dbRoleEnvSchema.shape), ...Object.keys(envSchema.shape)])
    for (const key of namedKeys('ops')) expect([key, owner.has(key)]).toEqual([key, true])
    expect(namedKeys('pooler')).toEqual(Object.keys(poolerEnvSchema.shape))
    expect(namedKeys('postgres')).toEqual(['POSTGRES_PASSWORD'])
    expect(namedKeys('redis')).toEqual(['REDIS_PASSWORD'])
  })
})

// The variables of a service as its container gets them: its templates filled with made up values, then what the composition sets
const filled: Record<string, string> = {
  DATABASE_URL: 'postgresql://platform_app:made-up-password@pgbouncer:6432/platform',
  REDIS_URL: 'redis://:made-up-password@redis:6379',
  JWT_SECRET: 'a'.repeat(48),
  CREDENTIALS_ENCRYPTION_KEY: '1'.repeat(64),
  CONSENT_HASH_KEY: 'b'.repeat(48),
  UNSUBSCRIBE_TOKEN_KEY: 'c'.repeat(48),
  SELLER_INDEX_KEY: 'd'.repeat(48),
  METRICS_BEARER_TOKEN: 'e'.repeat(48),
  AWS_ACCESS_KEY_ID: 'made-up-key',
  AWS_SECRET_ACCESS_KEY: 'made-up-secret',
  S3_BUCKET: 'made-up-bucket',
  RESEND_API_KEY: 're_made_up',
  EMAIL_FROM: 'noreply@example.org',
  META_APP_SECRET: 'f'.repeat(32),
  META_WEBHOOK_VERIFY_TOKEN: 'g'.repeat(32)
}

const domains: Record<string, string> = {
  APP_DOMAIN: 'app.platform.test',
  API_DOMAIN: 'api.platform.test',
  CDN_DOMAIN: 'cdn.platform.test'
}

function containerEnv(name: 'api' | 'worker', blank?: string): Record<string, string> {
  const fromFiles = envFilesOf(name).flatMap(file =>
    [...template(file)].map(([key, value]) => [key, value || (filled[key] ?? '')] as const)
  )
  const set = Object.entries(service(name).environment ?? {}).map(
    ([key, value]) =>
      [
        key,
        value.replace(/\$\{([A-Z_]+):\?[^}]*\}/g, (_match, found: string) => domains[found] ?? '')
      ] as const
  )
  const env: Record<string, string> = Object.fromEntries([...fromFiles, ...set])
  if (blank !== undefined) env[blank] = ''
  return env
}

// What the shell of a service refuses to start without, for what its program would accept empty
const guarded = (name: string): string[] =>
  [...(service(name).entrypoint ?? []).join(' ').matchAll(/\$\$\{([A-Z_]+):\?/g)].map(
    match => match[1] ?? ''
  )

describe('a missing secret', () => {
  it.each(['api', 'worker'] as const)('lets the %s start with every template filled', name => {
    expect(() => parseEnv(containerEnv(name))).not.toThrow()
    expect(() => parseMetaEnv(containerEnv(name))).not.toThrow()
  })

  it.each(['api', 'worker'] as const)('keeps the %s down, whichever it is', name => {
    const required = envFilesOf(name).flatMap(file =>
      [...template(file)].filter(([, value]) => value === '').map(([key]) => key)
    )
    expect(required.sort()).toEqual(Object.keys(filled).sort())
    for (const key of required) {
      if (guarded(name).includes(key)) continue
      // The Meta variables are read by the schema of their plugin
      const read = key.startsWith('META_') ? parseMetaEnv : parseEnv
      expect([key, refuses(() => read(containerEnv(name, key)))]).toEqual([key, true])
    }
  })

  it.each([
    ['api', ['METRICS_BEARER_TOKEN']],
    ['worker', ['METRICS_BEARER_TOKEN']],
    ['postgres', ['POSTGRES_PASSWORD', 'PGBOUNCER_AUTH_PASSWORD']],
    ['pgbouncer', ['PGBOUNCER_AUTH_PASSWORD']],
    ['redis', ['REDIS_PASSWORD']]
  ])('is refused by the shell of %s', (name, keys) => {
    expect(guarded(name)).toEqual(keys)
  })

  it('stops the composition itself for the directory, the domains and the images', () => {
    // Every interpolation of Compose, braced or not (`$$` is a dollar of the container)
    const code = composeText.replace(/^\s*#.*$/gm, '').replaceAll('$$', '')
    const used = [...code.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)(:\?)?/g)]

    expect(used.length).toBeGreaterThan(0)
    for (const [found, name, guard] of used) {
      expect([found, name, guard]).toEqual([found, name, ':?'])
    }
    expect(namedKeys('compose').sort()).toEqual([...new Set(used.map(match => match[1]))].sort())
  })
})

function refuses(run: () => unknown): boolean {
  try {
    run()
    return false
  } catch {
    return true
  }
}

describe('the proxy', () => {
  it('is compiled from the modules the repository pins, never from newer ones', () => {
    const dockerfile = read('docker/caddy.Dockerfile')
    expect(dockerfile).toContain('go build -mod=readonly')
    expect(dockerfile).toContain('COPY docker/caddy/go.mod docker/caddy/go.sum ./')
    const mod = read('docker/caddy/go.mod')
    expect(mod).toContain('github.com/caddyserver/caddy/v2 v2.11.9')
    // CVE-2026-78661: fixed in 0.62.0
    const net = /golang\.org\/x\/net v0\.(\d+)\./.exec(mod)
    expect(Number(net?.[1])).toBeGreaterThanOrEqual(62)
  })

  const caddyfile = read('deploy/caddy/Caddyfile')

  it('serves the api paths of the platform alone on the host of the api', () => {
    expect(caddyfile).toContain('@public path /api/v1/* /socket.io/*')
  })

  it('answers no peer but the ones of the edge, which the composition lists', () => {
    expect(caddyfile).toContain('abort @notEdge')
    const ranges = service('caddy').environment?.['EDGE_PEER_RANGES'] ?? ''
    // The ranges of https://www.cloudflare.com/ips-v4 and ips-v6, read 2026-12-04
    expect(ranges.split(' ')).toHaveLength(22)
    expect(ranges).not.toMatch(/(^| )(0\.0\.0\.0\/0|::\/0|10\.|172\.16\.|192\.168\.|127\.)/)
  })

  it('writes no header, no query and no token of an invitation to a log', () => {
    expect(caddyfile).toContain('request>headers delete')
    const found = /request>uri regexp (\S+) (\S+)$/m.exec(caddyfile)
    // The same pattern in JavaScript: its flag goes apart and the references of Go are $1 and $2
    const pattern = new RegExp((found?.[1] ?? '').replace('(?i)', ''), 'gi')
    const replacement = (found?.[2] ?? '').replace(/\$\{(\d)\}/g, '$$$1')
    const redact = (uri: string): string => uri.replace(pattern, replacement)

    expect(redact('/login?token=abc')).toBe('/login?REDACTED')
    expect(redact('/invitations/abc123')).toBe('/invitations/REDACTED')
    expect(redact('/api/v1//Invitations//abc123/accept?x=1')).toBe(
      '/api/v1//Invitations//REDACTED/accept?REDACTED'
    )
    expect(redact('/api/v1/orders/7')).toBe('/api/v1/orders/7')
  })

  it('has no admin endpoint', () => {
    expect(caddyfile).toMatch(/^\s+admin off$/m)
  })
})
