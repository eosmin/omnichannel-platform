import 'reflect-metadata'

import type { DynamicModule, FactoryProvider, ValueProvider } from '@nestjs/common'

import { STORAGE_TIMEOUTS } from '@platform/core/storage-module'

import { StoragePlatformModule } from './storage-platform.module'

// Unit specs do not read the environment of the machine
jest.mock('@platform/core/config/env', () => ({
  env: {
    NODE_ENV: 'test',
    S3_BUCKET: 'bucket',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'id',
    AWS_SECRET_ACCESS_KEY: 'secret',
    S3_FORCE_PATH_STYLE: true,
    S3_CONNECTION_TIMEOUT_MS: 1001,
    S3_IDLE_TIMEOUT_MS: 1002,
    S3_OPERATION_TIMEOUT_MS: 1003,
    S3_COPY_TIMEOUT_MS: 1004
  }
}))

describe('StoragePlatformModule', () => {
  const [storage] = Reflect.getMetadata('imports', StoragePlatformModule) as DynamicModule[]
  const providers = (storage?.providers ?? []) as (ValueProvider | FactoryProvider)[]
  const expected = { connectionMs: 1001, idleMs: 1002, operationMs: 1003, copyMs: 1004 }

  it('gives the service the limits of the environment', () => {
    expect(providers).toContainEqual({ provide: STORAGE_TIMEOUTS, useValue: expected })
  })

  it('gives the client of the bucket the same limits', () => {
    const client = providers.find(
      (provider): provider is FactoryProvider => 'useFactory' in provider
    )
    const s3 = client?.useFactory() as {
      config: { requestHandler: { idleMs: number; copyIdleMs: number } }
      destroy(): void
    }
    expect(s3.config.requestHandler).toMatchObject({ idleMs: 1002, copyIdleMs: 1004 })
    s3.destroy()
  })
})
