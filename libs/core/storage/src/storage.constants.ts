export const S3_CLIENT = Symbol('S3_CLIENT')
export const STORAGE_BUCKET = Symbol('STORAGE_BUCKET')
export const STORAGE_TIMEOUTS = Symbol('STORAGE_TIMEOUTS')

// What the system says when the store can not be reached or the connection is lost
export const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ENETDOWN',
  'EHOSTDOWN',
  'EPERM',
  'EACCES',
  'EAI_FAIL'
])

// What S3 names the answer for a bucket that has no default encryption configured
export const ENCRYPTION_NOT_CONFIGURED = 'ServerSideEncryptionConfigurationNotFoundError'
