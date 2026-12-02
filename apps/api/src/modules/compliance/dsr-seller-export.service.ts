import { Injectable } from '@nestjs/common'
import { PinoLogger } from 'nestjs-pino'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import {
  ComplianceConfig,
  DsrExportDownloadVia,
  DsrResourceTypes,
  openDsrExportPassword
} from '@platform/core/compliance'
import { CredentialCipher } from '@platform/core/crypto'
import { PrismaService } from '@platform/core/database'
import { DsrStatus, DsrType } from '@platform/core/domain'
import {
  ErrorCodes,
  errorName,
  HttpStatusCodes,
  PlatformException,
  resourceNotFound
} from '@platform/core/errors'
import { ExportContentTypes } from '@platform/core/exports'
import { StorageService } from '@platform/core/storage-module'

import type { Actor } from '../tenancy'

import { inOrganizationTransaction } from './dsr-seller-context'

const TYPE = DsrType.EXCLUDED_SUBJECT_SELLER

export interface DsrSellerExportAnswer {
  url: string
  filename: string
  expiresInSeconds: number
  fileExpiresAt: string
  // The password of the encrypted ZIP. It leaves in this answer only (never logged, never audited); the reviewer gives it to the seller by a
  // CHANNEL OTHER THAN the one that carries the link, so that whoever holds one holds nothing
  password: string
}

function notReady(): PlatformException {
  return new PlatformException(
    ErrorCodes.DSR_SELLER_EXPORT_NOT_READY,
    'the file of the seller request is not ready',
    HttpStatusCodes.CONFLICT
  )
}

// The file of an approved request for a seller's data (DSR-seller PR 2b). The request belongs to the ORGANIZATION: it is looked for by its id AND
// the organization of the guard, so a request of another organization is the same 404 as one that does not exist. The bytes never pass through
// the api: the answer is a signed link of a few minutes to the object in the bucket. Every link is audited with who asked for it, and no mail is
// sent (the request has no address): the reviewer hands the file over.
@Injectable()
export class DsrSellerExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly cipher: CredentialCipher,
    private readonly logger: PinoLogger
  ) {
    this.logger.setContext(DsrSellerExportService.name)
  }

  async download(organizationId: string, id: string, actor: Actor): Promise<DsrSellerExportAnswer> {
    const row = await inOrganizationTransaction(this.prisma, organizationId, actor.userId, tx =>
      tx.dataSubjectRequest.findFirst({
        where: { id, organizationId, type: TYPE },
        select: {
          status: true,
          resultKey: true,
          resultPasswordSealed: true,
          resultExpiresAt: true
        }
      })
    )
    if (row === null) throw resourceNotFound('data request')
    // Only while the request stands (approved, or closed with its file still inside its date): a rejected or cancelled one hands nothing over
    const standing: readonly string[] = [DsrStatus.IN_PROGRESS, DsrStatus.COMPLETED]
    if (
      !standing.includes(row.status) ||
      row.resultKey === null ||
      row.resultPasswordSealed === null ||
      row.resultExpiresAt === null ||
      row.resultExpiresAt <= new Date()
    ) {
      throw notReady()
    }
    // A file the bucket no longer holds (a lifecycle rule, a purge race) hands over nothing. Any other failure of the bucket is thrown:
    // a store that is down is not a file that is gone
    if ((await this.storage.head(row.resultKey)) === null) throw notReady()
    let password: string
    try {
      password = openDsrExportPassword(this.cipher, id, row.resultPasswordSealed)
    } catch (error) {
      // The kind of error only: no request data, no password
      this.logger.error(
        { organizationId, requestId: id, errorName: errorName(error) },
        'the password of a seller data export could not be opened'
      )
      throw notReady()
    }
    const url = await this.storage.downloadUrl({
      key: row.resultKey,
      contentType: ExportContentTypes.ZIP,
      filename: ComplianceConfig.DSR_EXPORT_FILENAME,
      expiresInSeconds: ComplianceConfig.DSR_EXPORT_DOWNLOAD_URL_SECONDS
    })
    this.audit.log({
      action: AuditAction.DSR_EXPORT_DOWNLOADED,
      actor: { userId: actor.userId },
      organizationId,
      storeId: actor.storeId,
      resourceType: DsrResourceTypes.REQUEST,
      resourceId: id,
      // Who and how: never the link, never the password
      metadata: { type: TYPE, via: DsrExportDownloadVia.REVIEWER },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
    return {
      url,
      filename: ComplianceConfig.DSR_EXPORT_FILENAME,
      expiresInSeconds: ComplianceConfig.DSR_EXPORT_DOWNLOAD_URL_SECONDS,
      fileExpiresAt: row.resultExpiresAt.toISOString(),
      password
    }
  }
}
