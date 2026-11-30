import { Module } from '@nestjs/common'

import { DsrOpenWorkService } from '@platform/core/customer-erasure'
import {
  CompliancePlatformModule,
  CryptoPlatformModule,
  QueuesPlatformModule
} from '@platform/core/http'

import { TenancyModule } from '../tenancy'

import {
  ConsentController,
  CookieConsentController,
  DsrFormController,
  DsrPublicController,
  DsrReviewController
} from './compliance.controller'
import { ConsentService } from './consent.service'
import { CookieConsentService } from './cookie-consent.service'
import { DsrExportDownloadService } from './dsr-export-download.service'
import { DsrFormService } from './dsr-form.service'
import { DsrIntakeService } from './dsr-intake.service'
import { DSR_EXECUTOR_PROBE, dsrExecutorProbe, DsrReviewService } from './dsr-review.service'
import { DsrSellerExportService } from './dsr-seller-export.service'
import { DsrSellerIndexService } from './dsr-seller-index.service'
import { DsrSellerController, DsrSellerIndexController } from './dsr-seller.controller'
import { DsrSellerService } from './dsr-seller.service'
import { DsrVerifyService } from './dsr-verify.service'

// The consents of customers and the answers to the cookie banner (TDD_05 §10, Step 7.2). The erasure and the requests of the
// people it is about (DSR) are in the modules of customers and, later, of the requests.
@Module({
  imports: [TenancyModule, CompliancePlatformModule, QueuesPlatformModule, CryptoPlatformModule],
  controllers: [
    ConsentController,
    CookieConsentController,
    DsrFormController,
    DsrPublicController,
    DsrReviewController,
    DsrSellerController,
    DsrSellerIndexController
  ],
  providers: [
    ConsentService,
    CookieConsentService,
    DsrIntakeService,
    DsrFormService,
    DsrOpenWorkService,
    DsrReviewService,
    DsrSellerExportService,
    DsrSellerIndexService,
    DsrSellerService,
    DsrVerifyService,
    DsrExportDownloadService,
    { provide: DSR_EXECUTOR_PROBE, useValue: dsrExecutorProbe }
  ]
})
export class ComplianceModule {}
