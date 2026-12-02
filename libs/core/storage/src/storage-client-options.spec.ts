import { S3Client } from '@aws-sdk/client-s3'

import { StorageRequestTimeouts } from '@platform/core/storage'

import { createS3Client } from './storage.module'

// 3 attempts is also the default of the SDK, so only what the client is built with tells them apart
jest.mock('@aws-sdk/client-s3', () => ({
  ...jest.requireActual<object>('@aws-sdk/client-s3'),
  S3Client: jest.fn(() => ({ middlewareStack: { add: jest.fn() } }))
}))

describe('what the client of the storage is built with', () => {
  it('says how many attempts it makes', () => {
    createS3Client({
      bucket: 'bucket',
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      forcePathStyle: true
    })
    expect(S3Client).toHaveBeenCalledWith(
      expect.objectContaining({ maxAttempts: StorageRequestTimeouts.MAX_ATTEMPTS })
    )
  })
})
