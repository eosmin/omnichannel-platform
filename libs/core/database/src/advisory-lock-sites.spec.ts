import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// Every place of the code that takes a PostgreSQL advisory lock is listed here with where its wait is limited. A job that waits for a lock
// ends after JobLockTimeout when its transaction was opened by JobContext (job-context.ts); a lock taken anywhere else waits as long as the
// role of the connection allows. A new `pg_advisory_*` call that is not in this list fails the suite: whoever adds it says which of the two
// cases it is, and a lock outside JobContext that a job can reach is written in the plan with the step that owns it.
//
// `lockStoreForWrite` and `lockStoreScope` (store-lock.ts) are the one place the store locks are taken, so the many services that call
// them are covered by the entry of that file, not listed one by one.
const LIMITED = 'job-context' // inside a transaction that JobContext opened (a job), or the api (the role has its own limit)
const OWN = 'own limit' // the call itself bounds the wait (try lock, or a function with its own lock_timeout)

const SITES: Record<string, { count: number; limit: typeof LIMITED | typeof OWN; why: string }> = {
  'libs/core/database/src/store-lock.ts': {
    count: 1,
    limit: LIMITED,
    why: 'the store locks of the services of the api and of the jobs (inbound, shipping, pickups, remittances, inventory)'
  },
  'apps/worker/src/analytics/analytics-rollup.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'the rollup runs under forStore in analytics.processor'
  },
  'apps/worker/src/compliance/dsr-intake.worker.ts': {
    count: 1,
    limit: LIMITED,
    why: 'the intake of a data request runs under forStore'
  },
  'apps/worker/src/retention/audit-cold-exporter.service.ts': {
    count: 1,
    limit: OWN,
    why: 'pg_try_advisory_xact_lock: it never waits'
  },
  'libs/core/finance/src/finance-posting.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'lockSource, inside the unit of work of the posting (JobContext.inOrganization)'
  },
  'libs/fiscal/runtime/src/fiscal-documents.service.ts': {
    count: 4,
    limit: LIMITED,
    why: 'inTx / inUnit open the organization context (JobContext.inOrganization)'
  },
  'libs/core/auth/src/magic-link-issuer.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'a request of the api: the role platform_app carries ApiLockTimeout'
  },
  'apps/api/src/modules/compliance/dsr-export-download.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'a request of the api (the role has its own limit)'
  },
  'apps/api/src/modules/counts/counts.support.ts': { count: 1, limit: LIMITED, why: 'api request' },
  'apps/api/src/modules/finance/finance.support.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request, and the jobs that share the books service run inside JobContext'
  },
  'apps/api/src/modules/fiscal/fiscal-annex-constancy.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request'
  },
  'apps/api/src/modules/fiscal/fiscal-annex-month-hold.ts': {
    count: 1,
    limit: OWN,
    why: 'pg_try_advisory_xact_lock: it never waits'
  },
  'apps/api/src/modules/notifications/notifications.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request'
  },
  'apps/api/src/modules/notifications/push-subscriptions.service.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request'
  },
  'apps/api/src/modules/transfers/transfers.support.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request'
  },
  'apps/api/src/modules/warehouses/warehouses.support.ts': {
    count: 1,
    limit: LIMITED,
    why: 'api request'
  }
}

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'generated', 'dist', '.nx', 'migrations'])
const CALL = /pg_(?:try_)?advisory_(?:xact_)?lock/g

function sourcesUnder(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) sourcesUnder(path, found)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) found.push(path)
  }
  return found
}

describe('the advisory locks of the code', () => {
  const root = join(__dirname, '../../../..')
  const found = new Map<string, number>()
  for (const base of ['apps', 'libs']) {
    for (const file of sourcesUnder(join(root, base))) {
      const text = readFileSync(file, 'utf8')
      // The words in a comment or a string that names a lock are not calls: only a call to the function counts
      const calls = [...text.matchAll(CALL)].filter(match => {
        const line = text.slice(
          text.lastIndexOf('\n', match.index) + 1,
          text.indexOf('\n', match.index)
        )
        return (
          !/^\s*(\/\/|\*|\/\*)/.test(line) &&
          text.slice(match.index + match[0].length).startsWith('(')
        )
      })
      if (calls.length > 0) found.set(relative(root, file), calls.length)
    }
  }

  it('are all listed with where their wait is limited, so a new one is a decision and not an accident', () => {
    expect(Object.fromEntries([...found].sort())).toEqual(
      Object.fromEntries(
        Object.entries(SITES)
          .map(([file, site]) => [file, site.count])
          .sort()
      )
    )
  })

  it('has a reason for every entry', () => {
    for (const [file, site] of Object.entries(SITES)) {
      expect({ file, why: site.why.length > 0 }).toEqual({ file, why: true })
    }
  })
})
