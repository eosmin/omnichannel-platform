import { bucketEnvSchema } from '../bucket-env'

const valid: Record<string, string> = {
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  S3_BUCKET: 'platform-dev'
}

// The operator script acts on the real bucket: an empty credential or bucket name must stop it, naming the variable
describe('bucketEnvSchema', () => {
  it('accepts the three variables and applies the defaults', () => {
    const parsed = bucketEnvSchema.parse(valid)
    expect(parsed.AWS_REGION).toBe('us-east-1')
    expect(parsed.S3_FORCE_PATH_STYLE).toBe(false)
  })

  it.each(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET'])(
    'refuses %s empty, naming the variable',
    name => {
      const result = bucketEnvSchema.safeParse({ ...valid, [name]: '' })
      expect(result.success).toBe(false)
      expect(JSON.stringify(result.error?.issues.map(issue => issue.path))).toContain(name)
    }
  )

  it.each(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET'])(
    'refuses %s missing',
    name => {
      const env: Record<string, string> = { ...valid }
      delete env[name]
      expect(bucketEnvSchema.safeParse(env).success).toBe(false)
    }
  )

  it.each(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET'])(
    'refuses %s made of blanks',
    name => {
      for (const blank of [' ', '\n', ' \t\n']) {
        expect(bucketEnvSchema.safeParse({ ...valid, [name]: blank }).success).toBe(false)
      }
    }
  )

  it.each(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET'] as const)(
    'trims the trailing newline or space of %s (a docker secret)',
    name => {
      expect(bucketEnvSchema.parse({ ...valid, [name]: ' value\n' })[name]).toBe('value')
    }
  )
})
