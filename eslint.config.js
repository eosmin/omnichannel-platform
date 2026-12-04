import { createRequire } from 'node:module'
import path from 'node:path'

import { defineConfig } from 'eslint/config'
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import nx from '@nx/eslint-plugin'
import importX from 'eslint-plugin-import-x'
import nextPlugin from '@next/eslint-plugin-next'

const processEnvBan = {
  selector: "MemberExpression[object.name='process'][property.name='env']",
  message: 'Read configuration through the validated env object'
}

const conversationStatusBan = {
  selector:
    "CallExpression[callee.property.name='update'][callee.object.property.name='conversation'] > ObjectExpression > Property[key.name='data'] > ObjectExpression > Property[key.name='status']",
  message: 'Change conversation status through ConversationsService.updateStatus'
}

// The stock of the platform changes in ONE place (TDD_16 §8): see eslint-inventory-bans.cjs, where the rule lives so
// that a spec can run it (scripts/lib/inventory-write-bans.spec.ts)
const { inventoryWriteBans } = createRequire(import.meta.url)('./eslint-inventory-bans.cjs')

// The ledger of the organization is written in ONE place (TDD_18 §9.2): see eslint-finance-bans.cjs, where the rule lives so
// that a spec can run it (scripts/lib/finance-write-bans.spec.ts)
const { financeWriteBans } = createRequire(import.meta.url)('./eslint-finance-bans.cjs')

// The states of the shipping module change in the service that owns them (TDD_17 §8): see eslint-shipping-bans.cjs,
// where the rules live so that a spec can run them (scripts/lib/shipping-state-bans.spec.ts)
const { shippingStateBans, orderPriceApprovalBans } = createRequire(import.meta.url)(
  './eslint-shipping-bans.cjs'
)

// A checkbox or switch of apps/web never carries its initial state (TDD_17 §4.14): see eslint-web-controls.cjs, where the
// rule lives so that a spec can run it (scripts/lib/web-controls-rule.spec.ts)
const { webControlsPlugin } = createRequire(import.meta.url)('./eslint-web-controls.cjs')

const prismaTransactionBan = {
  selector: "CallExpression[callee.property.name='$transaction']",
  message: 'Use PrismaService.transaction(fn) so the tenant context is set (TDD_01 §3.2)'
}

// The answers and statuses of the api are built by libs/core/domain/errors (HttpStatusCodes, and
// resourceNotFound, resourceConflict, unauthorized): the usual second ways of writing them are
// refused (a number in PlatformException or HttpException, @HttpCode, res.status, res.sendStatus or
// res.writeHead; a constant of your own; the three codes by hand). A bare `{ status: 404 }` cannot be
// told from any other object and is left to review.
//
// A NEW STATUS in HttpStatusCodes also goes in the names of the "constant of your own" selector
// below (errors.spec.ts fails if it does not).
const STATUS_NUMBER = '/^[1-5][0-9]{2}$/'
const STATUS_ARGUMENT = `Literal[raw=${STATUS_NUMBER}]`
const httpStatusBans = [
  {
    selector: `NewExpression[callee.name=/^(PlatformException|HttpException)$/] > ${STATUS_ARGUMENT}`,
    message: 'Name the status: HttpStatusCodes.NOT_FOUND, not 404'
  },
  {
    // The number may come wrapped: `404 as const`, `404 satisfies number`
    selector: `NewExpression[callee.name=/^(PlatformException|HttpException)$/] > :matches(TSAsExpression, TSSatisfiesExpression) > ${STATUS_ARGUMENT}`,
    message: 'Name the status: HttpStatusCodes.NOT_FOUND, not 404'
  },
  {
    selector: `CallExpression[callee.name='HttpCode'] > ${STATUS_ARGUMENT}`,
    message: 'Name the status: @HttpCode(HttpStatusCodes.CREATED), not 201'
  },
  {
    selector: `CallExpression[callee.property.name=/^(status|sendStatus|writeHead)$/] > ${STATUS_ARGUMENT}`,
    message: 'Name the status: res.status(HttpStatusCodes.NOT_FOUND), not 404'
  },
  {
    selector: `VariableDeclarator[id.name=/^(HTTP_)?(OK|CREATED|ACCEPTED|NO_CONTENT|FOUND|BAD_REQUEST|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|REQUEST_TIMEOUT|CONFLICT|GONE|PRECONDITION_FAILED|PAYLOAD_TOO_LARGE|RANGE_NOT_SATISFIABLE|TOO_MANY_REQUESTS|INTERNAL|INTERNAL_SERVER_ERROR|SERVICE_UNAVAILABLE)$/] > ${STATUS_ARGUMENT}`,
    message: 'Use HttpStatusCodes from @platform/core/errors instead of a constant of your own'
  },
  {
    selector:
      "NewExpression[callee.name='PlatformException'] > MemberExpression[object.name='ErrorCodes'][property.name=/^(RESOURCE_NOT_FOUND|RESOURCE_CONFLICT|AUTH_UNAUTHORIZED)$/]",
    message:
      'Use resourceNotFound(), resourceConflict() or unauthorized() from @platform/core/errors'
  }
]

export default defineConfig([
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  importX.flatConfigs.recommended,
  importX.flatConfigs.typescript,

  {
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'],
    settings: {
      // The @platform/* aliases live in tsconfig.base.json. Without an explicit path the resolver
      // looks for a tsconfig.json from the directory ESLint runs in, so the result changed between
      // the IDE (root) and Nx (the project): aliases were unresolved from the root.
      'import-x/resolver': {
        typescript: { project: path.join(import.meta.dirname, 'tsconfig.base.json') }
      },
      // The workspace libs are internal imports wherever a package.json sits beside them (the one of
      // libs/api-client declares it free of side effects); without this they would count as external
      'import-x/internal-regex': '^@platform/'
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-expect-error': 'allow-with-description', 'ts-ignore': true }
      ],

      'no-console': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../../../*'],
              message: 'Use a workspace alias instead of deep relative imports'
            },
            {
              group: ['@platform/core/config'],
              message: 'Only libs/core may read env; apps/web uses its own lib/env.ts'
            }
          ]
        }
      ],
      'no-restricted-syntax': [
        'error',
        processEnvBan,
        conversationStatusBan,
        prismaTransactionBan,
        ...inventoryWriteBans,
        ...financeWriteBans,
        ...shippingStateBans,
        ...orderPriceApprovalBans,
        ...httpStatusBans
      ],

      'import-x/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling'],
          'newlines-between': 'always',
          alphabetize: { order: 'asc' }
        }
      ],

      '@nx/enforce-module-boundaries': [
        'error',
        {
          depConstraints: [
            {
              sourceTag: 'scope:api',
              onlyDependOnLibsWithTags: [
                'scope:core',
                'scope:core-domain',
                'scope:plugins',
                'scope:plugins-sdk',
                'scope:channels',
                'scope:remote-channels',
                'scope:shipping',
                'scope:fiscal-runtime',
                'scope:fiscal-sdk'
              ]
            },
            {
              sourceTag: 'scope:worker',
              onlyDependOnLibsWithTags: [
                'scope:core',
                'scope:core-domain',
                'scope:plugins',
                'scope:plugins-sdk',
                'scope:channels',
                'scope:remote-channels',
                'scope:shipping',
                'scope:fiscal-runtime',
                'scope:fiscal-sdk'
              ]
            },
            {
              // The fiscal documents (TDD_18 §8): the port knows only the domain; a provider package sees the port and the domain, like a
              // carrier sees the SDK; the runtime (lifecycle, registry, the composition root of the providers) joins the port, the
              // providers and core. Core never reaches any of them.
              sourceTag: 'scope:fiscal-sdk',
              onlyDependOnLibsWithTags: ['scope:core-domain']
            },
            {
              sourceTag: 'scope:fiscal',
              onlyDependOnLibsWithTags: ['scope:fiscal-sdk', 'scope:core-domain']
            },
            {
              sourceTag: 'scope:fiscal-runtime',
              onlyDependOnLibsWithTags: [
                'scope:core',
                'scope:core-domain',
                'scope:fiscal-sdk',
                'scope:fiscal'
              ]
            },
            {
              sourceTag: 'scope:web',
              onlyDependOnLibsWithTags: ['scope:core-domain', 'scope:api-client']
            },
            {
              sourceTag: 'scope:widget',
              onlyDependOnLibsWithTags: ['scope:core-domain']
            },
            {
              sourceTag: 'scope:api-client',
              onlyDependOnLibsWithTags: ['scope:core-domain']
            },
            {
              sourceTag: 'scope:channels-shared',
              onlyDependOnLibsWithTags: ['scope:plugins-sdk', 'scope:core', 'scope:core-domain']
            },
            {
              sourceTag: 'scope:channels',
              // A channel plugin is built over the shared client of its provider, which is the one lib
              // tagged scope:channels-shared: two channel plugins never import each other
              onlyDependOnLibsWithTags: [
                'scope:plugins-sdk',
                'scope:core',
                'scope:core-domain',
                'scope:channels-shared'
              ]
            },
            {
              // What a process needs to run the channel plugins that live outside the platform (the registry sync, their health
              // round): it joins the plugins runtime, which holds the registry, with the connections of the channels. It sits
              // apart because the runtime already reaches the channels library, and that one never reaches the runtime
              sourceTag: 'scope:remote-channels',
              onlyDependOnLibsWithTags: [
                'scope:core',
                'scope:core-domain',
                'scope:plugins',
                'scope:plugins-sdk',
                'scope:channels'
              ]
            },
            {
              // A carrier plugin sees only what a third-party plugin sees: the SDK and the domain
              sourceTag: 'scope:carriers',
              onlyDependOnLibsWithTags: ['scope:plugins-sdk', 'scope:core-domain']
            },
            {
              sourceTag: 'scope:plugins',
              // The runtime lists the official channel and carrier plugins, so it reaches their libraries. It also reads the
              // address of a manifest with the check of url-safety (a leaf library with no dependency of its own)
              onlyDependOnLibsWithTags: [
                'scope:plugins-sdk',
                'scope:core-domain',
                'scope:channels',
                'scope:channels-shared',
                'scope:carriers',
                'scope:url-safety'
              ]
            },
            // The SDK is what a third-party plugin compiles against: it never reaches the runtime
            {
              // The shipping engine (ShippingService and what it draws): core, plus the SDK whose types it speaks. It never
              // reaches the runtime that holds the carriers: the callers pass the plugin in
              sourceTag: 'scope:shipping',
              onlyDependOnLibsWithTags: ['scope:core', 'scope:core-domain', 'scope:plugins-sdk']
            },
            {
              sourceTag: 'scope:plugins-sdk',
              onlyDependOnLibsWithTags: ['scope:core-domain']
            },
            {
              sourceTag: 'scope:core',
              onlyDependOnLibsWithTags: ['scope:core', 'scope:core-domain']
            },
            {
              sourceTag: 'scope:tooling',
              onlyDependOnLibsWithTags: ['scope:core', 'scope:core-domain']
            },
            {
              sourceTag: 'scope:core-domain',
              onlyDependOnLibsWithTags: ['scope:core-domain']
            }
          ]
        }
      ]
    }
  },

  // The Next.js app also lints its React and Next rules
  {
    files: ['apps/web/**/*.ts', 'apps/web/**/*.tsx'],
    plugins: { '@next/next': nextPlugin, 'web-controls': webControlsPlugin },
    settings: { next: { rootDir: 'apps/web' } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      'web-controls/no-fixed-initial-checked': 'error'
    }
  },

  // The service worker has its own program (webworker types, no dom), which the project service
  // would not find from the tsconfig of the app
  {
    files: ['apps/web/sw.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './apps/web/tsconfig.sw.json',
        tsconfigRootDir: import.meta.dirname
      }
    }
  },

  // The libraries that build the modules of the apps may import the validated env; everything else
  // gets it through them. A block replaces the whole rule, so the deep-relative-import pattern is
  // repeated.
  {
    files: ['libs/core/http/**/*.ts', 'libs/core/platform/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../../../*'],
              message: 'Use a workspace alias instead of deep relative imports'
            }
          ]
        }
      ]
    }
  },

  // The suites of the whole system build the real app of the api and talk to it over HTTP, so they
  // reach into it by path. Nothing depends on them.
  {
    files: ['tests/**/*.ts', 'apps/web-e2e/**/*.ts'],
    rules: { '@nx/enforce-module-boundaries': 'off' }
  },

  // A few files reach other projects by path on purpose: the env validator cross-checks the schemas of
  // the api, the worker and an app against their .env.example files, the root prisma.config.ts is
  // the re-export the Prisma CLI looks for, which loads it without the tsconfig aliases, and two scripts
  // read only the constants of connection-urls: the barrel of database-testing would load the generated
  // Prisma client into a spec of `workspace`, which the unit-tests job runs without `prisma generate`. The spec of the
  // production composition checks its templates of secrets against the same schemas the env validator reads
  {
    files: [
      'scripts/validate-env-example.ts',
      'scripts/lib/dev-services.ts',
      'scripts/lib/not-valid-constraints.ts',
      'scripts/lib/production-compose.spec.ts',
      'prisma.config.ts'
    ],
    rules: { '@nx/enforce-module-boundaries': 'off' }
  },

  // Plain JavaScript (the Rspack configs): no type information, and the CommonJS globals
  {
    files: ['**/*.cjs'],
    languageOptions: {
      ...tseslint.configs.disableTypeChecked.languageOptions,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        __dirname: 'readonly'
      }
    },
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      '@typescript-eslint/no-require-imports': 'off'
    }
  },

  // Scripts and the seed are allowed to print; everything else uses Pino
  {
    files: [
      'scripts/**/*.ts',
      'libs/core/database/prisma/seed.ts',
      'libs/core/database/prisma/dev-fixtures.ts',
      'tests/load/**/*.js'
    ],
    rules: { 'no-console': 'off' }
  },

  // The specs say the number on purpose: they are what pins the statuses the code gives
  {
    files: ['**/*.spec.ts', 'tests/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', processEnvBan, conversationStatusBan, prismaTransactionBan]
    }
  },

  // The single files allowed to read process.env
  {
    files: [
      'apps/web/lib/env.ts',
      // What only the server of Next reads when it runs: apart, so that no page carries it
      'apps/web/lib/server-env.ts',
      'apps/web/next.config.ts',
      // Sets TZ to UTC before anything else of the worker loads (it writes, it reads no configuration)
      'apps/worker/src/utc-timezone.ts',
      'apps/widget/src/env.ts',
      'libs/core/platform/config/env.ts',
      'scripts/db-role-env.ts',
      'scripts/bucket-env.ts',
      'scripts/queue-env.ts',
      // The gate and publication of a release: Node runs it with no install, so it reads and checks its own variables
      'scripts/lib/release.ts',
      'libs/core/database/testing/connection-urls.ts',
      'libs/core/database/testing/replica-database.ts',
      // The switch of the suites for Row-Level Security (TEST_RLS_ENFORCE), read where the other test variables are
      'libs/core/database/testing/rls-enforcement.ts',
      // Its spec sets and restores the variables the function reads
      'libs/core/database/testing/connection-urls.spec.ts',
      // Tooling that starts a process with the env of the shell (`pnpm dev`) or points the tests at a
      // database (`pnpm db:test:prepare`), as the suites do
      'scripts/dev-service.ts',
      'scripts/prepare-test-database.ts',
      'apps/api/src/testing/test-env.ts',
      'apps/worker/src/testing/test-env.ts',
      'libs/core/redis/src/testing/test-env.ts',
      'tests/helpers/env.ts',
      'apps/web-e2e/support/env.ts',
      'libs/core/database/prisma/seed-env.ts',
      'prisma.config.ts',
      'libs/core/database/prisma.config.ts'
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        conversationStatusBan,
        prismaTransactionBan,
        ...inventoryWriteBans,
        ...financeWriteBans,
        ...shippingStateBans,
        ...orderPriceApprovalBans,
        ...httpStatusBans
      ]
    }
  },

  // InventoryService and everything of the inventory engine: the one place that writes levels and movements
  {
    files: ['libs/core/inventory/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        processEnvBan,
        conversationStatusBan,
        prismaTransactionBan,
        ...financeWriteBans,
        ...shippingStateBans,
        ...orderPriceApprovalBans,
        ...httpStatusBans
      ]
    }
  },

  // The posting service and everything of the ledger engine: the one place that writes entries, lines and balances (the
  // specs keep their own block above, which leaves these bans out)
  {
    files: ['libs/core/finance/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        processEnvBan,
        conversationStatusBan,
        prismaTransactionBan,
        ...inventoryWriteBans,
        ...shippingStateBans,
        ...orderPriceApprovalBans,
        ...httpStatusBans
      ]
    }
  },

  // The shipping services: the one place that writes the states of the shipping module. The specs keep their own
  // block above, which leaves these bans out
  {
    files: ['libs/core/shipping/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        processEnvBan,
        conversationStatusBan,
        prismaTransactionBan,
        ...inventoryWriteBans,
        ...financeWriteBans,
        ...orderPriceApprovalBans,
        ...httpStatusBans
      ]
    }
  },

  // OrdersService and its module: the one place that writes the approval of a price
  {
    files: ['apps/api/src/modules/orders/**/*.ts'],
    ignores: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        processEnvBan,
        conversationStatusBan,
        prismaTransactionBan,
        ...inventoryWriteBans,
        ...financeWriteBans,
        ...shippingStateBans,
        ...httpStatusBans
      ]
    }
  },

  // PrismaService is the only place allowed to call $transaction, besides the development fixtures,
  // which run as the owner with no tenant context and no PrismaService
  {
    files: ['libs/core/database/src/prisma.service.ts', 'libs/core/database/src/dev-fixtures.ts'],
    rules: {
      'no-restricted-syntax': ['error', processEnvBan, conversationStatusBan, ...httpStatusBans]
    }
  },

  {
    ignores: ['**/dist/**', '**/generated/**', '**/.next/**', '**/coverage/**', '.nx/**']
  }
])
