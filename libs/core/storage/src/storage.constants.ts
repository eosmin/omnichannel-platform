export const S3_CLIENT = Symbol('S3_CLIENT')
export const STORAGE_BUCKET = Symbol('STORAGE_BUCKET')
export const STORAGE_TIMEOUTS = Symbol('STORAGE_TIMEOUTS')

// What S3 names the answer for a bucket that has no default encryption configured
export const ENCRYPTION_NOT_CONFIGURED = 'ServerSideEncryptionConfigurationNotFoundError'
