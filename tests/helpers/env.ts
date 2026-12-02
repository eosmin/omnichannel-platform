import { resolve } from 'node:path'

import { config } from 'dotenv-flow'

import { connectionUrls } from '@platform/core/database-testing'

// Runs before any suite (jest setupFiles), because the app reads its env when it is imported.
//
// The base is the same as the integration suites and the images of CI use: the laptop's .env.local
// first, then .env.example for what is missing. A variable that is already set is never replaced,
// so the shell, and CI, win over both.
config({ path: resolve(__dirname, '../..'), pattern: '.env.local', silent: true })
config({ path: resolve(__dirname, '../..'), pattern: '.env.example', silent: true })

// The app under test connects as platform_app, the role the api runs with, and directly to
// Postgres, unless TEST_POOLER_URL sends it through PgBouncer (`pnpm test:pooler`, jest.pooler.config.cts).
// It must not be able to do more than the real api can.
process.env['NODE_ENV'] = 'test'
process.env['DATABASE_URL'] = connectionUrls().app
delete process.env['DATABASE_REPLICA_URL']
// The suites exercise the bound path: the switch of the binding (Step 7.3-S18) is ON for them, whatever the example says (the deployments have it
// OFF until the owner turns it on). The suites of the off path build their own cipher (tests/api/sealed-binding-switch.spec.ts)
process.env['SEALED_BINDING_ENABLED'] = 'true'
// One proxy in front, so that each request can come from an address of its own: the rate limit is
// counted in a Redis that every run shares
process.env['TRUST_PROXY_HOPS'] = '1'

// The suites write as the owner of the database. A DIRECT_DATABASE_URL left in the shell that points
// at a shared or production server must stop the run, not receive its rows.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const databaseHost = new URL(connectionUrls().owner).hostname
if (!LOCAL_HOSTS.has(databaseHost)) {
  throw new Error(`the security suite only runs against a local database, not ${databaseHost}`)
}

// Builds an app with the toy channel of the suites switched on (`E2E_TOY_PLUGIN=1`, which only a test environment
// accepts) and puts the variable back: the plugins module reads it when the app is built
export async function withToyChannel<T>(build: () => Promise<T>): Promise<T> {
  const before = process.env['E2E_TOY_PLUGIN']
  process.env['E2E_TOY_PLUGIN'] = '1'
  try {
    return await build()
  } finally {
    if (before === undefined) delete process.env['E2E_TOY_PLUGIN']
    else process.env['E2E_TOY_PLUGIN'] = before
  }
}

// For a suite that runs a command as its process would: the variables it reads, set before the command is imported
export function setEnvOfSuite(variables: Record<string, string>): void {
  Object.assign(process.env, variables)
}

export function unsetEnvOfSuite(name: string): void {
  delete process.env[name]
}
