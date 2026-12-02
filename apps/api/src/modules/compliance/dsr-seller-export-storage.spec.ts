import type { PinoLogger } from 'nestjs-pino'

import type { AuditService } from '@platform/core/audit-module'
import type { CredentialCipher } from '@platform/core/crypto'
import type { PrismaService } from '@platform/core/database'
import { DsrStatus } from '@platform/core/domain'
import { ErrorCodes, StorageUnavailableError } from '@platform/core/errors'
import type { StorageService } from '@platform/core/storage-module'

import { DsrSellerExportService } from './dsr-seller-export.service'

jest.mock('./dsr-seller-context', () => ({
  inOrganizationTransaction: jest.fn(() =>
    Promise.resolve({
      status: 'completed',
      resultKey: 'k',
      resultPasswordSealed: 'sealed',
      resultExpiresAt: new Date(Date.now() + 60_000)
    })
  )
}))

describe('DsrSellerExportService, what the bucket says', () => {
  const service = (head: jest.Mock): DsrSellerExportService =>
    new DsrSellerExportService(
      {} as PrismaService,
      { log: jest.fn() } as unknown as AuditService,
      { head } as unknown as StorageService,
      {} as CredentialCipher,
      { setContext: jest.fn() } as unknown as PinoLogger
    )
  const download = (head: jest.Mock): Promise<unknown> =>
    service(head).download('org', 'id', { userId: 'u' } as never)

  it('is mocked on a status under which the file is handed over', () => {
    expect(String(DsrStatus.COMPLETED)).toBe('completed')
  })

  it('says the request is not ready only for a file that is not there', async () => {
    await expect(download(jest.fn().mockResolvedValue(null))).rejects.toMatchObject({
      code: ErrorCodes.DSR_SELLER_EXPORT_NOT_READY
    })
  })

  it.each([
    ['the store refuses the connection', new StorageUnavailableError('ECONNREFUSED')],
    ['the store does not answer in time', new StorageUnavailableError('AbortError')],
    ['the store refuses us', new Error('access denied')]
  ])('lets the failure through when %s', async (_name, failure) => {
    await expect(download(jest.fn().mockRejectedValue(failure))).rejects.toBe(failure)
  })
})
