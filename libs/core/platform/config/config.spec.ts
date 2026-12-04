import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ApiPoolConnectTimeout, JobLockTimeout } from '@platform/core/errors'
import { StorageRequestTimeouts } from '@platform/core/storage'

import { parseEnv } from './env-schema'

const validEnv: Record<string, string> = {
  API_URL: 'http://localhost:8080',
  DATABASE_URL: 'postgresql://platform:pw@localhost:6432/platform_dev',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  // A deployed environment needs its own (the cases below take it away); the others do not
  CONSENT_HASH_KEY: 'h'.repeat(40),
  UNSUBSCRIBE_TOKEN_KEY: 'u'.repeat(40),
  SELLER_INDEX_KEY: 'k'.repeat(40),
  CREDENTIALS_ENCRYPTION_KEY: 'a'.repeat(64),
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  S3_BUCKET: 'platform-dev',
  SMTP_URL: 'smtp://localhost:1025'
}

describe('parseEnv', () => {
  it('accepts the required variables and applies the defaults', () => {
    const env = parseEnv(validEnv)
    expect(env.NODE_ENV).toBe('development')
    expect(env.PORT).toBe(8080)
    expect(env.S3_FORCE_PATH_STYLE).toBe(false)
    expect(env.BULL_BOARD_ENABLED).toBe(false)
    expect(env.CLAMAV_PORT).toBe(3310)
  })

  it('coerces numbers and parses string booleans', () => {
    const env = parseEnv({
      ...validEnv,
      PORT: '9090',
      S3_FORCE_PATH_STYLE: 'true',
      BULL_BOARD_ENABLED: 'false'
    })
    expect(env.PORT).toBe(9090)
    expect(env.S3_FORCE_PATH_STYLE).toBe(true)
    expect(env.BULL_BOARD_ENABLED).toBe(false)
  })

  describe('DATABASE_POOL_CONNECT_TIMEOUT_MS, how long the api waits for a connection of the pool', () => {
    it('is the wait of a tenant transaction by default, and a blank variable is the same as none', () => {
      expect(parseEnv(validEnv).DATABASE_POOL_CONNECT_TIMEOUT_MS).toBe(
        ApiPoolConnectTimeout.DEFAULT_MS
      )
      expect(
        parseEnv({ ...validEnv, DATABASE_POOL_CONNECT_TIMEOUT_MS: '' })
          .DATABASE_POOL_CONNECT_TIMEOUT_MS
      ).toBe(ApiPoolConnectTimeout.DEFAULT_MS)
    })

    it('takes a number of milliseconds inside the bounds', () => {
      for (const ms of [ApiPoolConnectTimeout.MIN_MS, 8_000, ApiPoolConnectTimeout.MAX_MS]) {
        expect(
          parseEnv({ ...validEnv, DATABASE_POOL_CONNECT_TIMEOUT_MS: String(ms) })
            .DATABASE_POOL_CONNECT_TIMEOUT_MS
        ).toBe(ms)
      }
    })

    it.each(['0', '1000', String(ApiPoolConnectTimeout.MIN_MS - 1), '60001', '5.5', 'soon'])(
      'refuses %s: under the wait of a tenant transaction, above the bound, or not a whole number',
      value => {
        expect(() => parseEnv({ ...validEnv, DATABASE_POOL_CONNECT_TIMEOUT_MS: value })).toThrow()
      }
    )
  })

  describe('the limits of the storage', () => {
    const names = [
      ['S3_CONNECTION_TIMEOUT_MS', StorageRequestTimeouts.DEFAULTS.connectionMs],
      ['S3_IDLE_TIMEOUT_MS', StorageRequestTimeouts.DEFAULTS.idleMs],
      ['S3_OPERATION_TIMEOUT_MS', StorageRequestTimeouts.DEFAULTS.operationMs],
      ['S3_COPY_TIMEOUT_MS', StorageRequestTimeouts.DEFAULTS.copyMs]
    ] as const

    it.each(names)(
      '%s has a default, also when blank, and takes a number in bounds',
      (name, ms) => {
        expect(parseEnv(validEnv)[name]).toBe(ms)
        expect(parseEnv({ ...validEnv, [name]: '' })[name]).toBe(ms)
        expect(parseEnv({ ...validEnv, [name]: '8000' })[name]).toBe(8000)
      }
    )

    it.each(names)('%s refuses no limit, a limit out of bounds and a fraction', name => {
      for (const value of ['0', '99', '600001', '5.5', 'soon']) {
        expect(() => parseEnv({ ...validEnv, [name]: value })).toThrow()
      }
    })
  })

  it('takes the bounds themselves', () => {
    for (const name of [
      'S3_CONNECTION_TIMEOUT_MS',
      'S3_OPERATION_TIMEOUT_MS',
      'S3_COPY_TIMEOUT_MS'
    ] as const) {
      for (const ms of [StorageRequestTimeouts.MIN_MS, StorageRequestTimeouts.MAX_MS]) {
        expect(parseEnv({ ...validEnv, [name]: String(ms) })[name]).toBe(ms)
      }
    }
    const idle = String(StorageRequestTimeouts.MAX_MS)
    expect(parseEnv({ ...validEnv, S3_IDLE_TIMEOUT_MS: idle }).S3_IDLE_TIMEOUT_MS).toBe(600_000)
  })

  // The SDK holds the body of a big upload up to 6 s waiting for the store to say continue, with no byte moving
  it('S3_IDLE_TIMEOUT_MS refuses a limit that would cut a big upload before its body leaves', () => {
    expect(() => parseEnv({ ...validEnv, S3_IDLE_TIMEOUT_MS: '6999' })).toThrow()
    expect(parseEnv({ ...validEnv, S3_IDLE_TIMEOUT_MS: '7000' }).S3_IDLE_TIMEOUT_MS).toBe(7000)
  })

  describe('E2E_USER_RATE_LIMIT, the budget per person raised for the e2e suite', () => {
    it('is unset by default, and the test environment may raise it to a number above the real one', () => {
      expect(parseEnv(validEnv).E2E_USER_RATE_LIMIT).toBeUndefined()
      expect(
        parseEnv({ ...validEnv, NODE_ENV: 'test', E2E_USER_RATE_LIMIT: '100000' })
          .E2E_USER_RATE_LIMIT
      ).toBe(100000)
    })

    it('can only be raised, never lowered to or under the real budget, and never past the bound', () => {
      for (const value of ['600', '10', '1000001']) {
        expect(() =>
          parseEnv({ ...validEnv, NODE_ENV: 'test', E2E_USER_RATE_LIMIT: value })
        ).toThrow(/E2E_USER_RATE_LIMIT/)
      }
    })

    it.each(['development', 'production', 'staging'])('is refused in %s', environment => {
      expect(() =>
        parseEnv({ ...validEnv, NODE_ENV: environment, E2E_USER_RATE_LIMIT: '100000' })
      ).toThrow(/E2E_USER_RATE_LIMIT/)
    })
  })

  describe('E2E_MAGIC_LINK_LIMIT, the limit of magic links raised for the e2e suite', () => {
    it('is unset by default, and the test environment may raise it to a number', () => {
      expect(parseEnv(validEnv).E2E_MAGIC_LINK_LIMIT).toBeUndefined()
      expect(
        parseEnv({ ...validEnv, NODE_ENV: 'test', E2E_MAGIC_LINK_LIMIT: '50' }).E2E_MAGIC_LINK_LIMIT
      ).toBe(50)
    })

    it('treats an empty value as not set, like the other optional variables', () => {
      expect(
        parseEnv({ ...validEnv, E2E_MAGIC_LINK_LIMIT: '' }).E2E_MAGIC_LINK_LIMIT
      ).toBeUndefined()
    })

    it('is refused where mail is really sent, even with NODE_ENV=test', () => {
      expect(() =>
        parseEnv({
          ...validEnv,
          NODE_ENV: 'test',
          E2E_MAGIC_LINK_LIMIT: '50',
          RESEND_API_KEY: 're_key'
        })
      ).toThrow(/E2E_MAGIC_LINK_LIMIT/)
    })

    it.each(['development', 'production', 'staging'])(
      'is refused, not ignored, when NODE_ENV is %s',
      nodeEnv => {
        expect(() =>
          parseEnv({
            ...validEnv,
            NODE_ENV: nodeEnv,
            E2E_MAGIC_LINK_LIMIT: '50',
            RESEND_API_KEY: 're_key',
            FRONTEND_URL: 'https://app.example.com',
            WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
            TRUST_PROXY_HOPS: '1'
          })
        ).toThrow(/E2E_MAGIC_LINK_LIMIT/)
      }
    )

    it.each(['5', '0', '-1', '101', '1000', 'many', '7.5', 'Infinity'])(
      'takes only a whole number above the real limit and within the bound, not %s',
      value => {
        expect(() =>
          parseEnv({ ...validEnv, NODE_ENV: 'test', E2E_MAGIC_LINK_LIMIT: value })
        ).toThrow(/E2E_MAGIC_LINK_LIMIT/)
      }
    )
  })

  describe('PLUGIN_ALLOW_LOCAL_COMMANDS_URL, a plugin that answers on this machine, for the suites', () => {
    // What a deployed environment requires, so that the only thing wrong with it is the switch
    const deployed = {
      ...validEnv,
      RESEND_API_KEY: 're_key',
      FRONTEND_URL: 'https://app.example.com',
      WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
      TRUST_PROXY_HOPS: '1'
    }
    const issueOf = (env: Record<string, string>): string => {
      try {
        parseEnv(env)
      } catch (error) {
        return (error as Error).message
      }
      return ''
    }

    it('is off by default and only the test environment may turn it on', () => {
      expect(parseEnv(validEnv).PLUGIN_ALLOW_LOCAL_COMMANDS_URL).toBe(false)
      expect(
        parseEnv({ ...validEnv, NODE_ENV: 'test', PLUGIN_ALLOW_LOCAL_COMMANDS_URL: 'true' })
          .PLUGIN_ALLOW_LOCAL_COMMANDS_URL
      ).toBe(true)
      expect(
        parseEnv({ ...deployed, NODE_ENV: 'production', PLUGIN_ALLOW_LOCAL_COMMANDS_URL: 'false' })
          .PLUGIN_ALLOW_LOCAL_COMMANDS_URL
      ).toBe(false)
    })

    it.each(['development', 'production', 'staging'])(
      'is refused, not ignored, when NODE_ENV is %s',
      nodeEnv => {
        expect(
          issueOf({ ...deployed, NODE_ENV: nodeEnv, PLUGIN_ALLOW_LOCAL_COMMANDS_URL: 'true' })
        ).toContain('PLUGIN_ALLOW_LOCAL_COMMANDS_URL is for NODE_ENV=test only')
      }
    )

    it('is refused where mail is really sent, even with NODE_ENV=test (a copy of the CI settings)', () => {
      expect(
        issueOf({ ...deployed, NODE_ENV: 'test', PLUGIN_ALLOW_LOCAL_COMMANDS_URL: 'true' })
      ).toContain('cannot be set where mail is really sent')
    })

    it.each(['1', 'yes', 'on', 'maybe'])('takes only true or false, not %s', value => {
      expect(
        issueOf({ ...validEnv, NODE_ENV: 'test', PLUGIN_ALLOW_LOCAL_COMMANDS_URL: value })
      ).toContain('PLUGIN_ALLOW_LOCAL_COMMANDS_URL')
    })
  })

  it('refuses to start without a required variable, naming it', () => {
    const withoutDatabase = { ...validEnv }
    delete withoutDatabase.DATABASE_URL
    expect(() => parseEnv(withoutDatabase)).toThrow(/DATABASE_URL/)
  })

  it('rejects a short JWT secret and a key that is not 32 bytes of hex', () => {
    expect(() => parseEnv({ ...validEnv, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/)
    expect(() => parseEnv({ ...validEnv, CREDENTIALS_ENCRYPTION_KEY: 'zz'.repeat(32) })).toThrow(
      /CREDENTIALS_ENCRYPTION_KEY/
    )
  })

  it('takes a previous encryption key only when it is 64 hex characters, not the current key and not the placeholder', () => {
    const previous = 'b'.repeat(64)
    expect(parseEnv({ ...validEnv, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: previous })).toMatchObject({
      CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: previous
    })
    expect(parseEnv(validEnv).CREDENTIALS_ENCRYPTION_KEY_PREVIOUS).toBeUndefined()
    for (const bad of [
      'zz'.repeat(32),
      'b'.repeat(63),
      validEnv['CREDENTIALS_ENCRYPTION_KEY'],
      '0'.repeat(64)
    ]) {
      expect(() => parseEnv({ ...validEnv, CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: bad })).toThrow(
        /CREDENTIALS_ENCRYPTION_KEY_PREVIOUS/
      )
    }
  })

  it('treats an empty optional URL as invalid, which is why .env.example comments them out', () => {
    expect(() => parseEnv({ ...validEnv, SENTRY_DSN: '' })).toThrow(/SENTRY_DSN/)
    expect(parseEnv(validEnv).SENTRY_DSN).toBeUndefined()
  })

  it('knows no provider: the variables of a channel plugin are its own (META_* is parsed by libs/channels/meta)', () => {
    const env = parseEnv({ ...validEnv, META_APP_SECRET: 'x', META_GRAPH_ORIGIN: 'not even a url' })
    expect(Object.keys(env).filter(key => key.startsWith('META_'))).toEqual([])
    // And a deployed environment is judged by the plugin, not here
    expect(() =>
      parseEnv({
        ...validEnv,
        NODE_ENV: 'production',
        RESEND_API_KEY: 're_key',
        FRONTEND_URL: 'https://app.example.com',
        WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
        TRUST_PROXY_HOPS: '1'
      })
    ).not.toThrow()
  })

  it('has no billing, AI, OAuth or staff variables', () => {
    const env = parseEnv(validEnv)
    expect(
      Object.keys(env).filter(key =>
        /^(STRIPE_|GOOGLE_|STAFF_|ANTHROPIC_|OPENAI_|FEATURE_)/.test(key)
      )
    ).toEqual([])
  })
})

describe('deployed environments', () => {
  const placeholders = {
    JWT_SECRET: 'change-me-to-at-least-32-characters-long-value',
    CREDENTIALS_ENCRYPTION_KEY: '0'.repeat(64)
  }

  it('accept the .env.example placeholders on a laptop', () => {
    expect(() => parseEnv({ ...validEnv, ...placeholders, NODE_ENV: 'development' })).not.toThrow()
    expect(() => parseEnv({ ...validEnv, ...placeholders, NODE_ENV: 'test' })).not.toThrow()
  })

  it.each(['staging', 'production'])('reject the placeholder secrets in %s', nodeEnv => {
    expect(() => parseEnv({ ...validEnv, ...placeholders, NODE_ENV: nodeEnv })).toThrow(
      /JWT_SECRET[\s\S]*CREDENTIALS_ENCRYPTION_KEY|CREDENTIALS_ENCRYPTION_KEY[\s\S]*JWT_SECRET/
    )
  })

  it('accept real secrets in production, sending through Resend', () => {
    expect(() =>
      parseEnv({
        ...validEnv,
        NODE_ENV: 'production',
        RESEND_API_KEY: 're_key',
        FRONTEND_URL: 'https://app.example.com',
        WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
        TRUST_PROXY_HOPS: '1'
      })
    ).not.toThrow()
  })

  describe('the storage variables', () => {
    const production = {
      ...validEnv,
      NODE_ENV: 'production',
      RESEND_API_KEY: 're_key',
      FRONTEND_URL: 'https://app.example.com',
      WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
      TRUST_PROXY_HOPS: '1'
    }
    const cases = ['S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].flatMap(name =>
      ['development', 'production'].map(nodeEnv => [name, nodeEnv] as const)
    )

    it.each(cases)('refuse %s empty in %s, naming the variable', (name, nodeEnv) => {
      const base = nodeEnv === 'production' ? production : validEnv
      expect(() => parseEnv({ ...base, NODE_ENV: nodeEnv, [name]: '' })).toThrow(new RegExp(name))
    })

    it.each(
      cases.flatMap(([name, nodeEnv]) =>
        [' ', '\n', ' \t\n'].map(blank => [name, nodeEnv, blank] as const)
      )
    )('refuse %s blank in %s (%j)', (name, nodeEnv, blank) => {
      const base = nodeEnv === 'production' ? production : validEnv
      expect(() => parseEnv({ ...base, NODE_ENV: nodeEnv, [name]: blank })).toThrow(
        new RegExp(name)
      )
    })

    it.each(['S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])(
      'trims the trailing newline or space of %s (a docker secret)',
      name => {
        const env = parseEnv({ ...validEnv, [name]: ' value\n' })
        expect(env[name as 'S3_BUCKET']).toBe('value')
      }
    )

    it.each(cases)('refuse %s missing in %s', (name, nodeEnv) => {
      const base: Record<string, string> = {
        ...(nodeEnv === 'production' ? production : validEnv),
        NODE_ENV: nodeEnv
      }
      delete base[name]
      expect(() => parseEnv(base)).toThrow(new RegExp(name))
    })
  })

  it.each(['staging', 'production'])('refuse to send through SMTP in %s', nodeEnv => {
    expect(() => parseEnv({ ...validEnv, NODE_ENV: nodeEnv })).toThrow(/RESEND_API_KEY/)
  })

  it('reports the missing key once, not once per rule', () => {
    const none: Record<string, string> = { ...validEnv, NODE_ENV: 'production' }
    delete none['SMTP_URL']
    try {
      parseEnv(none)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      expect(message.match(/RESEND_API_KEY/g)).toHaveLength(2) // The path of the issue and its text
      return
    }
    throw new Error('parseEnv accepted a production env without a transport')
  })
})

describe('email transport', () => {
  it('needs Resend or SMTP, and says which variables to set', () => {
    const none = { ...validEnv }
    delete none.SMTP_URL
    expect(() => parseEnv(none)).toThrow(/RESEND_API_KEY.*SMTP_URL/)
    expect(() => parseEnv({ ...none, RESEND_API_KEY: 're_key' })).not.toThrow()
  })
})

describe('EMAIL_FROM', () => {
  it('accepts a bare address and the "Name <address>" form', () => {
    // Out of the box the sender has the name of the product: a bare address is shown as a stranger
    expect(parseEnv(validEnv).EMAIL_FROM).toBe('Omnichannel Platform <noreply@platform.local>')
    expect(parseEnv({ ...validEnv, EMAIL_FROM: 'ventas@mitienda.com' }).EMAIL_FROM).toBe(
      'ventas@mitienda.com'
    )
    expect(
      parseEnv({ ...validEnv, EMAIL_FROM: 'Mi Tienda <ventas@mitienda.com>' }).EMAIL_FROM
    ).toBe('Mi Tienda <ventas@mitienda.com>')
  })

  it('rejects a bad address, with or without a name', () => {
    for (const value of ['not-an-email', 'Mi Tienda <not-an-email>', 'a@b.com c@d.com', '<>']) {
      expect(() => parseEnv({ ...validEnv, EMAIL_FROM: value })).toThrow(/EMAIL_FROM/)
    }
  })
})

describe('EMAIL_FROM_NAME', () => {
  it('is optional and trimmed', () => {
    expect(parseEnv(validEnv).EMAIL_FROM_NAME).toBeUndefined()
    expect(parseEnv({ ...validEnv, EMAIL_FROM_NAME: '  Mi Tienda ' }).EMAIL_FROM_NAME).toBe(
      'Mi Tienda'
    )
    expect(parseEnv({ ...validEnv, EMAIL_FROM_NAME: 'Acme Inc., SA' }).EMAIL_FROM_NAME).toBe(
      'Acme Inc., SA'
    )
  })

  it('refuses a name that would need quoting in a header, or an empty one', () => {
    for (const value of [
      '',
      '   ',
      'Mi <Tienda>',
      'Mi "Tienda"',
      'a@b.com',
      'back\\slash',
      'a\r\nBcc: x'
    ]) {
      expect(() => parseEnv({ ...validEnv, EMAIL_FROM_NAME: value })).toThrow(/EMAIL_FROM_NAME/)
    }
  })
})

describe('VAPID keys', () => {
  it('are set together or not at all', () => {
    expect(parseEnv(validEnv).VAPID_PUBLIC_KEY).toBeUndefined()
    const both = {
      ...validEnv,
      VAPID_PUBLIC_KEY: 'B'.repeat(87),
      VAPID_PRIVATE_KEY: 'c'.repeat(43)
    }
    expect(parseEnv(both).VAPID_PRIVATE_KEY).toBe('c'.repeat(43))
    expect(() => parseEnv({ ...both, VAPID_PRIVATE_KEY: 'priv' })).toThrow(/VAPID/)
    expect(
      parseEnv({ ...validEnv, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' }).VAPID_PUBLIC_KEY
    ).toBeUndefined()
    expect(() => parseEnv({ ...validEnv, VAPID_PUBLIC_KEY: 'pub' })).toThrow(/VAPID/)
    expect(() => parseEnv({ ...validEnv, VAPID_PRIVATE_KEY: 'priv' })).toThrow(/VAPID/)
  })
})

describe('FISCAL_SIGNER_URL', () => {
  it('is optional: without it no provider that needs a signing service is offered, and a blank value is none', () => {
    expect(parseEnv(validEnv).FISCAL_SIGNER_URL).toBeUndefined()
    expect(parseEnv({ ...validEnv, FISCAL_SIGNER_URL: '' }).FISCAL_SIGNER_URL).toBeUndefined()
  })

  it('takes an http or https address, with a port and a path', () => {
    expect(
      parseEnv({ ...validEnv, FISCAL_SIGNER_URL: 'http://signer.internal:8113' }).FISCAL_SIGNER_URL
    ).toBe('http://signer.internal:8113')
    expect(
      parseEnv({ ...validEnv, FISCAL_SIGNER_URL: 'https://signer.internal/sign' }).FISCAL_SIGNER_URL
    ).toBe('https://signer.internal/sign')
  })

  describe('in a deployed environment', () => {
    const deployed = {
      ...validEnv,
      NODE_ENV: 'staging',
      TRUST_PROXY_HOPS: '1',
      FRONTEND_URL: 'https://app.example.com',
      WIDGET_SCRIPT_URL: 'https://widget.example.com/w.js',
      JWT_SECRET: 'z'.repeat(40),
      RESEND_API_KEY: 're_x'
    }

    it.each([
      'http://signer:8113',
      'http://signer.internal:8113',
      'http://10.0.4.5:8113',
      'http://172.20.0.2:8113',
      'http://192.168.1.9:8113',
      'http://127.0.0.1:8113',
      'http://[::1]:8113',
      'http://[fd12:3456::1]:8113',
      'http://[fe80::1]:8113',
      'http://169.254.10.4:8113',
      'http://signer.local:8113',
      'https://signer.example.com'
    ])('takes %s', url => {
      expect(() => parseEnv({ ...deployed, FISCAL_SIGNER_URL: url })).not.toThrow(
        /FISCAL_SIGNER_URL/
      )
    })

    it.each([
      'http://signer.example.com:8113',
      'http://203.0.113.9:8113',
      'http://172.32.0.1:8113',
      'http://10.attacker.example.com',
      'http://192.168.evil.com',
      'http://127.0.0.1.nip.io',
      'http://[2001:db8::1]:8113',
      'http://0.0.0.0:8113',
      'http://signer.example.com.:8113'
    ])('refuses %s: the key password would travel in clear over a public network', url => {
      expect(() => parseEnv({ ...deployed, FISCAL_SIGNER_URL: url })).toThrow(/FISCAL_SIGNER_URL/)
    })

    it('refuses the signing service in production until production is authorized', () => {
      expect(() =>
        parseEnv({
          ...deployed,
          NODE_ENV: 'production',
          FISCAL_SIGNER_URL: 'https://signer.example.com'
        })
      ).toThrow(/FISCAL_SIGNER_URL/)
    })
  })

  it('refuses an address with credentials in it, another scheme, or no address', () => {
    for (const value of ['http://user:pw@signer:8113', 'ftp://signer:8113', 'signer:8113']) {
      expect(() => parseEnv({ ...validEnv, FISCAL_SIGNER_URL: value })).toThrow(/FISCAL_SIGNER_URL/)
    }
  })
})

describe('ports', () => {
  it('reject an empty, fractional or out-of-range port', () => {
    for (const port of ['', ' ', '80.5', '0', '99999']) {
      expect(() => parseEnv({ ...validEnv, PORT: port })).toThrow(/PORT/)
    }
    expect(() => parseEnv({ ...validEnv, CLAMAV_PORT: '' })).toThrow(/CLAMAV_PORT/)
    expect(parseEnv({ ...validEnv, PORT: '65535' }).PORT).toBe(65535)
  })
})

describe('BULL_BOARD_ADMIN_EMAILS', () => {
  it('defaults to nobody', () => {
    expect(parseEnv(validEnv).BULL_BOARD_ADMIN_EMAILS).toEqual([])
    expect(parseEnv({ ...validEnv, BULL_BOARD_ADMIN_EMAILS: '' }).BULL_BOARD_ADMIN_EMAILS).toEqual(
      []
    )
  })

  it('splits, trims and lowercases a comma-separated list', () => {
    const env = parseEnv({
      ...validEnv,
      BULL_BOARD_ADMIN_EMAILS: ' Owner@Example.com ,ops@example.com,, '
    })
    expect(env.BULL_BOARD_ADMIN_EMAILS).toEqual(['owner@example.com', 'ops@example.com'])
  })

  it('rejects an entry that is not an email', () => {
    expect(() => parseEnv({ ...validEnv, BULL_BOARD_ADMIN_EMAILS: 'not-an-email' })).toThrow()
  })
})

describe('SESSION_MAX_AGE', () => {
  it('is 30 days by default, read in seconds', () => {
    expect(parseEnv(validEnv).SESSION_MAX_AGE).toBe(2_592_000)
    expect(parseEnv({ ...validEnv, SESSION_MAX_AGE: '14d' }).SESSION_MAX_AGE).toBe(1_209_600)
  })

  it('cannot be shorter than one refresh token, or the cap would cut every login short', () => {
    expect(() =>
      parseEnv({ ...validEnv, REFRESH_TOKEN_EXPIRES_IN: '7d', SESSION_MAX_AGE: '3d' })
    ).toThrow(/SESSION_MAX_AGE/)
  })

  it('may equal the refresh token: a login that never outlives one token', () => {
    expect(() =>
      parseEnv({ ...validEnv, REFRESH_TOKEN_EXPIRES_IN: '7d', SESSION_MAX_AGE: '7d' })
    ).not.toThrow()
  })

  it.each(['30', 'month', '-1d'])('refuses %j, naming the variable', value => {
    expect(() => parseEnv({ ...validEnv, SESSION_MAX_AGE: value })).toThrow(/SESSION_MAX_AGE/)
  })

  it('cannot be longer than a year: past that it is no cap, and the date overflows', () => {
    expect(parseEnv({ ...validEnv, SESSION_MAX_AGE: '365d' }).SESSION_MAX_AGE).toBe(31_536_000)
    expect(() => parseEnv({ ...validEnv, SESSION_MAX_AGE: '366d' })).toThrow(/365 days/)
    expect(() => parseEnv({ ...validEnv, SESSION_MAX_AGE: '99999999d' })).toThrow(/SESSION_MAX_AGE/)
  })
})

describe('session lifetimes and the proxy', () => {
  it('reads the token lifetimes in seconds, with the defaults of the TDD', () => {
    const env = parseEnv(validEnv)
    expect(env.JWT_EXPIRES_IN).toBe(900)
    expect(env.REFRESH_TOKEN_EXPIRES_IN).toBe(604_800)
    expect(
      parseEnv({ ...validEnv, JWT_EXPIRES_IN: '5m', REFRESH_TOKEN_EXPIRES_IN: '1d' })
    ).toMatchObject({
      JWT_EXPIRES_IN: 300,
      REFRESH_TOKEN_EXPIRES_IN: 86_400
    })
  })

  it.each(['15', '1w', 'fifteen', '-5m'])('refuses the lifetime %j, naming the variable', value => {
    expect(() => parseEnv({ ...validEnv, JWT_EXPIRES_IN: value })).toThrow(/JWT_EXPIRES_IN/)
  })

  it('trusts no proxy by default, and takes a number of hops', () => {
    expect(parseEnv(validEnv).TRUST_PROXY_HOPS).toBe(0)
    expect(parseEnv({ ...validEnv, TRUST_PROXY_HOPS: '1' }).TRUST_PROXY_HOPS).toBe(1)
    expect(() => parseEnv({ ...validEnv, TRUST_PROXY_HOPS: '-1' })).toThrow(/TRUST_PROXY_HOPS/)
    expect(() => parseEnv({ ...validEnv, TRUST_PROXY_HOPS: '2.5' })).toThrow(/TRUST_PROXY_HOPS/)
    // Believing more proxies than exist lets a client choose its own address
    expect(() => parseEnv({ ...validEnv, TRUST_PROXY_HOPS: '6' })).toThrow(/TRUST_PROXY_HOPS/)
  })
})

describe('TRUST_PROXY_HOPS in a deployed environment', () => {
  const deployed = {
    ...validEnv,
    RESEND_API_KEY: 're_key',
    FRONTEND_URL: 'https://app.example.com',
    WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js'
  }

  it.each(['staging', 'production'])(
    'must be set in %s, because forgetting it makes every client share the proxy address',
    nodeEnv => {
      expect(() => parseEnv({ ...deployed, NODE_ENV: nodeEnv })).toThrow(/TRUST_PROXY_HOPS/)
    }
  )

  it.each(['0', '1'])('accepts %s once it is said, 0 included (no proxy in front)', hops => {
    const env = parseEnv({ ...deployed, NODE_ENV: 'production', TRUST_PROXY_HOPS: hops })

    expect(env.TRUST_PROXY_HOPS).toBe(Number(hops))
  })

  it('is not demanded outside a deployed environment', () => {
    expect(() => parseEnv({ ...deployed, NODE_ENV: 'development' })).not.toThrow()
  })

  it('reports it by name, with what to count', () => {
    expect(() => parseEnv({ ...deployed, NODE_ENV: 'production' })).toThrow(
      /TRUST_PROXY_HOPS \(the number of proxies/
    )
  })
})

describe('FRONTEND_URL in a deployed environment', () => {
  const deployed = {
    ...validEnv,
    NODE_ENV: 'production',
    RESEND_API_KEY: 're_key',
    TRUST_PROXY_HOPS: '1'
  }

  it('keeps its laptop default outside a deployed environment', () => {
    expect(parseEnv(validEnv).FRONTEND_URL).toBe('http://localhost:3000')
  })

  it.each([
    ['the laptop default', undefined],
    ['localhost', 'https://localhost:3000'],
    ['a loopback address', 'https://127.0.0.1'],
    ['plain http', 'http://app.example.com']
  ])('refuses %s, because the magic links point there', (_name, value) => {
    const source = value === undefined ? deployed : { ...deployed, FRONTEND_URL: value }

    expect(() => parseEnv(source)).toThrow(/FRONTEND_URL/)
  })

  it.each([
    ['the laptop default', undefined],
    ['localhost', 'https://localhost:4173/widget.js'],
    ['plain http', 'http://cdn.example.com/widget.js']
  ])('refuses %s for the widget script, because the snippets point there', (_name, value) => {
    const source =
      value === undefined
        ? { ...deployed, FRONTEND_URL: 'https://app.example.com' }
        : { ...deployed, FRONTEND_URL: 'https://app.example.com', WIDGET_SCRIPT_URL: value }

    expect(() => parseEnv(source)).toThrow(/WIDGET_SCRIPT_URL/)
  })

  it('accepts the https address of the web app', () => {
    expect(() =>
      parseEnv({
        ...deployed,
        FRONTEND_URL: 'https://app.example.com',
        WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js'
      })
    ).not.toThrow()
  })
})

describe('DSR_PUBLIC_INTAKE_ENABLED, the public intake of data subject requests', () => {
  it('is off by default', () => {
    expect(parseEnv(validEnv).DSR_PUBLIC_INTAKE_ENABLED).toBe(false)
  })

  it('refuses to start when it is on before the whole flow of Step 7.2-H2b is ready (the sweep alone is not enough)', () => {
    expect(() => parseEnv({ ...validEnv, DSR_PUBLIC_INTAKE_ENABLED: 'true' })).toThrow(
      /DSR_PUBLIC_INTAKE_ENABLED/
    )
  })
})

describe('SEALED_BINDING_ENABLED, the switch of an operation that has no way back (Step 7.3-S18)', () => {
  it('is off by default', () => {
    expect(parseEnv(validEnv).SEALED_BINDING_ENABLED).toBe(false)
  })

  it('turns on only with an explicit true, and off with false', () => {
    expect(parseEnv({ ...validEnv, SEALED_BINDING_ENABLED: 'true' }).SEALED_BINDING_ENABLED).toBe(
      true
    )
    expect(parseEnv({ ...validEnv, SEALED_BINDING_ENABLED: 'false' }).SEALED_BINDING_ENABLED).toBe(
      false
    )
  })

  it('ignores the name it had in the first PR of the step: set to true it does not turn the switch on', () => {
    const parsed = parseEnv({ ...validEnv, SEALED_BINDING_SWEEP_ENABLED: 'true' })
    expect(parsed.SEALED_BINDING_ENABLED).toBe(false)
    expect(parsed.SEALED_BINDING_SWEEP_ENABLED).toBe('true')
  })

  it('refuses a value that is not a boolean, so nobody turns it on by mistake', () => {
    expect(() => parseEnv({ ...validEnv, SEALED_BINDING_ENABLED: 'maybe' })).toThrow(
      /SEALED_BINDING_ENABLED/
    )
  })
})

describe('CONSENT_HASH_KEY, the key of the cookie banner hashes (Step 7.2-K2)', () => {
  const withoutKey: Record<string, string> = Object.fromEntries(
    Object.entries(validEnv).filter(([name]) => name !== 'CONSENT_HASH_KEY')
  )
  const OWN_KEY = 'h'.repeat(40)
  const deployedWithoutKey: Record<string, string> = {
    ...withoutKey,
    RESEND_API_KEY: 're_key',
    FRONTEND_URL: 'https://app.example.com',
    WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
    TRUST_PROXY_HOPS: '1'
  }
  const deployed: Record<string, string> = { ...deployedWithoutKey, CONSENT_HASH_KEY: OWN_KEY }

  it('may be left out outside a deployed environment, and an empty value counts as left out', () => {
    expect(parseEnv(withoutKey).CONSENT_HASH_KEY).toBeUndefined()
    expect(parseEnv({ ...withoutKey, CONSENT_HASH_KEY: '' }).CONSENT_HASH_KEY).toBeUndefined()
  })

  it.each(['staging', 'production'])('is required in %s', nodeEnv => {
    expect(() => parseEnv({ ...deployedWithoutKey, NODE_ENV: nodeEnv })).toThrow(/CONSENT_HASH_KEY/)
    expect(() => parseEnv({ ...deployed, NODE_ENV: nodeEnv })).not.toThrow()
  })

  it('is refused in a deployed environment when it is the signing secret or the placeholder', () => {
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        CONSENT_HASH_KEY: withoutKey['JWT_SECRET'] ?? ''
      })
    ).toThrow(/CONSENT_HASH_KEY/)
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        CONSENT_HASH_KEY: deployed['CREDENTIALS_ENCRYPTION_KEY'] ?? ''
      })
    ).toThrow(/CONSENT_HASH_KEY/)
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        CONSENT_HASH_KEY: 'change-me-to-at-least-32-characters-long-value'
      })
    ).toThrow(/CONSENT_HASH_KEY/)
  })

  it('never puts the value of a refused key in the error, message or issues', () => {
    // The two values that are refused because they are another secret: the very case in which the value is worth hiding
    for (const value of [
      withoutKey['JWT_SECRET'] ?? '',
      withoutKey['CREDENTIALS_ENCRYPTION_KEY'] ?? ''
    ]) {
      let thrown: unknown
      try {
        parseEnv({ ...deployed, NODE_ENV: 'production', CONSENT_HASH_KEY: value })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeDefined()
      expect(JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object))).not.toContain(
        value
      )
      expect(String(thrown)).toMatch(/CONSENT_HASH_KEY/)
    }
  })

  it('takes at least 32 characters', () => {
    expect(() => parseEnv({ ...validEnv, CONSENT_HASH_KEY: 'short' })).toThrow(/CONSENT_HASH_KEY/)
  })
})

describe('COOKIE_CONSENT_RETENTION_ENABLED, the sweep of the cookie banner records (Step 7.2-K2)', () => {
  it('is off unless it is turned on, because the sweep deletes evidence of consent for good', () => {
    expect(parseEnv(validEnv).COOKIE_CONSENT_RETENTION_ENABLED).toBe(false)
    expect(
      parseEnv({ ...validEnv, COOKIE_CONSENT_RETENTION_ENABLED: 'false' })
        .COOKIE_CONSENT_RETENTION_ENABLED
    ).toBe(false)
    expect(
      parseEnv({ ...validEnv, COOKIE_CONSENT_RETENTION_ENABLED: 'true' })
        .COOKIE_CONSENT_RETENTION_ENABLED
    ).toBe(true)
  })
})

describe('UNSUBSCRIBE_TOKEN_KEY, the key of the one-click unsubscribe link (Step 7.3, B6b-3b2b)', () => {
  const withoutKey: Record<string, string> = Object.fromEntries(
    Object.entries(validEnv).filter(([name]) => name !== 'UNSUBSCRIBE_TOKEN_KEY')
  )
  const OWN_KEY = 'u'.repeat(40)
  const deployedWithoutKey: Record<string, string> = {
    ...withoutKey,
    RESEND_API_KEY: 're_key',
    FRONTEND_URL: 'https://app.example.com',
    WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
    TRUST_PROXY_HOPS: '1'
  }
  const deployed: Record<string, string> = { ...deployedWithoutKey, UNSUBSCRIBE_TOKEN_KEY: OWN_KEY }

  it('may be left out outside a deployed environment, and an empty value counts as left out', () => {
    expect(parseEnv(withoutKey).UNSUBSCRIBE_TOKEN_KEY).toBeUndefined()
    expect(
      parseEnv({ ...withoutKey, UNSUBSCRIBE_TOKEN_KEY: '' }).UNSUBSCRIBE_TOKEN_KEY
    ).toBeUndefined()
  })

  it.each(['staging', 'production'])('is required in %s', nodeEnv => {
    expect(() => parseEnv({ ...deployedWithoutKey, NODE_ENV: nodeEnv })).toThrow(
      /UNSUBSCRIBE_TOKEN_KEY/
    )
    expect(() => parseEnv({ ...deployed, NODE_ENV: nodeEnv })).not.toThrow()
  })

  it('is refused in a deployed environment when it is another secret or the placeholder', () => {
    for (const value of [
      withoutKey['JWT_SECRET'] ?? '',
      withoutKey['CREDENTIALS_ENCRYPTION_KEY'] ?? '',
      withoutKey['CONSENT_HASH_KEY'] ?? '',
      'change-me-to-at-least-32-characters-long-value'
    ]) {
      expect(() =>
        parseEnv({ ...deployed, NODE_ENV: 'production', UNSUBSCRIBE_TOKEN_KEY: value })
      ).toThrow(/UNSUBSCRIBE_TOKEN_KEY/)
    }
  })

  it('never puts the value of a refused key in the error', () => {
    const value = withoutKey['JWT_SECRET'] ?? ''
    let thrown: unknown
    try {
      parseEnv({ ...deployed, NODE_ENV: 'production', UNSUBSCRIBE_TOKEN_KEY: value })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeDefined()
    expect(JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object))).not.toContain(
      value
    )
  })

  it('takes at least 32 characters', () => {
    expect(() => parseEnv({ ...validEnv, UNSUBSCRIBE_TOKEN_KEY: 'short' })).toThrow(
      /UNSUBSCRIBE_TOKEN_KEY/
    )
  })
})

describe('UNSUBSCRIBE_TOKEN_KEY_PREVIOUS, the key before a rotation (Step 7.3, B6b-3b2b)', () => {
  const PREVIOUS = 'q'.repeat(40)
  const base: Record<string, string> = { ...validEnv, UNSUBSCRIBE_TOKEN_KEY: 'u'.repeat(40) }

  it('may be left out, and an empty value counts as left out', () => {
    expect(parseEnv(base).UNSUBSCRIBE_TOKEN_KEY_PREVIOUS).toBeUndefined()
    expect(
      parseEnv({ ...base, UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: '' }).UNSUBSCRIBE_TOKEN_KEY_PREVIOUS
    ).toBeUndefined()
  })

  it('is accepted when it is a key of its own', () => {
    expect(
      parseEnv({ ...base, UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: PREVIOUS }).UNSUBSCRIBE_TOKEN_KEY_PREVIOUS
    ).toBe(PREVIOUS)
  })

  it('takes at least 32 characters', () => {
    expect(() => parseEnv({ ...base, UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: 'short' })).toThrow(
      /UNSUBSCRIBE_TOKEN_KEY_PREVIOUS/
    )
  })

  it('is refused when it is the current key, another secret of the platform or the placeholder', () => {
    for (const value of [
      base['UNSUBSCRIBE_TOKEN_KEY'] ?? '',
      base['JWT_SECRET'] ?? '',
      base['CREDENTIALS_ENCRYPTION_KEY'] ?? '',
      base['CONSENT_HASH_KEY'] ?? '',
      'change-me-to-at-least-32-characters-long-value'
    ]) {
      expect(() => parseEnv({ ...base, UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: value })).toThrow(
        /UNSUBSCRIBE_TOKEN_KEY_PREVIOUS/
      )
    }
  })

  it('never puts the value of a refused key in the error', () => {
    const value = base['UNSUBSCRIBE_TOKEN_KEY'] ?? ''
    let thrown: unknown
    try {
      parseEnv({ ...base, UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: value })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeDefined()
    expect(JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object))).not.toContain(
      value
    )
  })
})

describe('JWT_SECRET and CREDENTIALS_ENCRYPTION_KEY are two different secrets (B5)', () => {
  const deployed: Record<string, string> = {
    ...validEnv,
    RESEND_API_KEY: 're_key',
    FRONTEND_URL: 'https://app.example.com',
    WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
    TRUST_PROXY_HOPS: '1'
  }
  const shared = 'b'.repeat(64)

  it.each(['staging', 'production'])('refuses one value for both in %s', nodeEnv => {
    expect(() => parseEnv({ ...deployed, NODE_ENV: nodeEnv })).not.toThrow()
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: nodeEnv,
        JWT_SECRET: shared,
        CREDENTIALS_ENCRYPTION_KEY: shared
      })
    ).toThrow(/JWT_SECRET must not be the same value as CREDENTIALS_ENCRYPTION_KEY/)
  })

  it('compares the hexadecimal key without regard to case', () => {
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        JWT_SECRET: shared.toUpperCase(),
        CREDENTIALS_ENCRYPTION_KEY: shared
      })
    ).toThrow(/JWT_SECRET must not be the same value/)
  })

  it('does not print the secret in the error', () => {
    let message = ''
    try {
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        JWT_SECRET: shared,
        CREDENTIALS_ENCRYPTION_KEY: shared
      })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    // It must throw (an empty message fails here) and never carry the value
    expect(message).toMatch(/JWT_SECRET must not be the same value/)
    expect(message).not.toContain(shared)
  })
})

describe('METRICS_BEARER_TOKEN, the token of the scraper of /metrics (B5)', () => {
  const TOKEN = 'm'.repeat(40)

  it('may be left out, and an empty value counts as left out', () => {
    expect(parseEnv(validEnv).METRICS_BEARER_TOKEN).toBeUndefined()
    expect(parseEnv({ ...validEnv, METRICS_BEARER_TOKEN: '' }).METRICS_BEARER_TOKEN).toBeUndefined()
  })

  it('is kept as given, and a short one is refused', () => {
    expect(parseEnv({ ...validEnv, METRICS_BEARER_TOKEN: TOKEN }).METRICS_BEARER_TOKEN).toBe(TOKEN)
    expect(() => parseEnv({ ...validEnv, METRICS_BEARER_TOKEN: 'short' })).toThrow(
      /METRICS_BEARER_TOKEN/
    )
  })

  it('is refused in a deployed environment when it is the signing secret, the encryption key or the placeholder', () => {
    const deployed: Record<string, string> = {
      ...validEnv,
      NODE_ENV: 'production',
      RESEND_API_KEY: 're_key',
      FRONTEND_URL: 'https://app.example.com',
      WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
      TRUST_PROXY_HOPS: '1'
    }
    expect(() => parseEnv({ ...deployed, METRICS_BEARER_TOKEN: TOKEN })).not.toThrow()
    const others = {
      CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: 'c'.repeat(64),
      UNSUBSCRIBE_TOKEN_KEY_PREVIOUS: 'p'.repeat(40)
    }
    for (const value of [
      deployed['JWT_SECRET'] ?? '',
      deployed['CREDENTIALS_ENCRYPTION_KEY'] ?? '',
      deployed['CONSENT_HASH_KEY'] ?? '',
      deployed['UNSUBSCRIBE_TOKEN_KEY'] ?? '',
      others.CREDENTIALS_ENCRYPTION_KEY_PREVIOUS,
      others.UNSUBSCRIBE_TOKEN_KEY_PREVIOUS,
      `change-me-${'x'.repeat(30)}`
    ]) {
      expect(() => parseEnv({ ...deployed, ...others, METRICS_BEARER_TOKEN: value })).toThrow(
        /METRICS_BEARER_TOKEN must be a value of its own/
      )
    }
  })
})

describe('SELLER_INDEX_KEY, the key of the blind index of the seller of an excluded-subject purchase (Step 7.2)', () => {
  const withoutKey: Record<string, string> = Object.fromEntries(
    Object.entries(validEnv).filter(([name]) => name !== 'SELLER_INDEX_KEY')
  )
  const OWN_KEY = 'k'.repeat(40)
  const deployedWithoutKey: Record<string, string> = {
    ...withoutKey,
    RESEND_API_KEY: 're_key',
    FRONTEND_URL: 'https://app.example.com',
    WIDGET_SCRIPT_URL: 'https://cdn.example.com/widget.js',
    TRUST_PROXY_HOPS: '1'
  }
  const deployed: Record<string, string> = { ...deployedWithoutKey, SELLER_INDEX_KEY: OWN_KEY }

  it('may be left out outside a deployed environment, and an empty value counts as left out', () => {
    expect(parseEnv(withoutKey).SELLER_INDEX_KEY).toBeUndefined()
    expect(parseEnv({ ...withoutKey, SELLER_INDEX_KEY: '' }).SELLER_INDEX_KEY).toBeUndefined()
  })

  it.each(['staging', 'production'])('is required in %s', nodeEnv => {
    expect(() => parseEnv({ ...deployedWithoutKey, NODE_ENV: nodeEnv })).toThrow(/SELLER_INDEX_KEY/)
    expect(() => parseEnv({ ...deployed, NODE_ENV: nodeEnv })).not.toThrow()
  })

  it('is refused in a deployed environment when it is another secret or the placeholder', () => {
    for (const value of [
      withoutKey['JWT_SECRET'] ?? '',
      withoutKey['CREDENTIALS_ENCRYPTION_KEY'] ?? '',
      withoutKey['CONSENT_HASH_KEY'] ?? '',
      withoutKey['UNSUBSCRIBE_TOKEN_KEY'] ?? '',
      'change-me-to-at-least-32-characters-long-value'
    ]) {
      expect(() =>
        parseEnv({ ...deployed, NODE_ENV: 'production', SELLER_INDEX_KEY: value })
      ).toThrow(/SELLER_INDEX_KEY/)
    }
  })

  it('never puts the value of a refused key in the error', () => {
    const value = withoutKey['JWT_SECRET'] ?? ''
    let thrown: unknown
    try {
      parseEnv({ ...deployed, NODE_ENV: 'production', SELLER_INDEX_KEY: value })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeDefined()
    expect(JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object))).not.toContain(
      value
    )
  })

  it('is refused when it is a previous key, or another key in another case', () => {
    const previous = 'p'.repeat(64)
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        CREDENTIALS_ENCRYPTION_KEY_PREVIOUS: previous,
        SELLER_INDEX_KEY: previous
      })
    ).toThrow(/SELLER_INDEX_KEY/)
    expect(() =>
      parseEnv({
        ...deployed,
        NODE_ENV: 'production',
        SELLER_INDEX_KEY: (withoutKey['CONSENT_HASH_KEY'] ?? '').toUpperCase()
      })
    ).toThrow(/SELLER_INDEX_KEY/)
  })

  it('takes at least 32 characters', () => {
    expect(() => parseEnv({ ...validEnv, SELLER_INDEX_KEY: 'short' })).toThrow(/SELLER_INDEX_KEY/)
  })
})

describe('JOB_LOCK_TIMEOUT_MS (how long the transaction of a job waits for a lock)', () => {
  it('is unset by default, so the worker uses JobLockTimeout.MS', () => {
    expect(parseEnv(validEnv).JOB_LOCK_TIMEOUT_MS).toBeUndefined()
  })

  it('takes an empty value as unset, so a template that always exports it does not stop the start', () => {
    expect(parseEnv({ ...validEnv, JOB_LOCK_TIMEOUT_MS: '' }).JOB_LOCK_TIMEOUT_MS).toBeUndefined()
  })

  it.each([JobLockTimeout.MIN_MS, 20_000, JobLockTimeout.MAX_MS])('accepts %i ms', ms => {
    expect(parseEnv({ ...validEnv, JOB_LOCK_TIMEOUT_MS: String(ms) }).JOB_LOCK_TIMEOUT_MS).toBe(ms)
  })

  it.each(['0', '999', '60001', '-5', '10.5', 'abc', '10s'])(
    'refuses %j at the start, so a typo cannot switch the limit off or make it longer than a transaction',
    value => {
      expect(() => parseEnv({ ...validEnv, JOB_LOCK_TIMEOUT_MS: value })).toThrow(
        /JOB_LOCK_TIMEOUT_MS/
      )
    }
  )

  it('is documented in .env.example with the default and the bounds', () => {
    const example = readFileSync(join(__dirname, '../../../../.env.example'), 'utf8')
    expect(example).toContain(`# JOB_LOCK_TIMEOUT_MS=${JobLockTimeout.MS}`)
    expect(example).toContain(`${JobLockTimeout.MIN_MS} to ${JobLockTimeout.MAX_MS}`)
  })
})
