import { Module } from '@nestjs/common'

import { CompliancePlatformModule, CryptoPlatformModule } from '@platform/core/http'

import { SellerIndexSweeper } from './seller-index.sweeper'
import { SellerRetentionEraser } from './seller-retention.eraser'

// The nightly making of the blind index of the sellers of the purchases from an excluded subject (Step 7.2). Imported by the module that declares the
// processor of the heavy queue (MediaModule), like the re-seal of the credentials: a provider outside it would bring the image down. The database,
// the audit and the logger are the global modules of the worker.
@Module({
  imports: [CompliancePlatformModule, CryptoPlatformModule],
  providers: [SellerIndexSweeper, SellerRetentionEraser],
  exports: [SellerIndexSweeper]
})
export class SellerIndexWorkerModule {}
