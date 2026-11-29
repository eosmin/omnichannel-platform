import { Module } from '@nestjs/common'

import { LedgerModule } from '@platform/core/finance-ledger'
import { CompliancePlatformModule, CryptoPlatformModule } from '@platform/core/http'
import { InventoryModule as InventoryEngineModule } from '@platform/core/inventory'
import { FiscalRuntimeModule } from '@platform/fiscal/runtime'

import { TenancyModule } from '../tenancy'

import { ExcludedSubjectPurchasesController } from './excluded-subject-purchases.controller'
import { ExcludedSubjectPurchasesService } from './excluded-subject-purchases.service'
import { PayablesService } from './payables.service'
import { PurchaseOrdersController } from './purchase-orders.controller'
import { PurchaseOrdersService } from './purchase-orders.service'
import { PurchaseReceivingService } from './purchase-receiving.service'
import { SupplierPaymentReturnsService } from './supplier-payment-returns.service'
import { SupplierPaymentsService } from './supplier-payments.service'
import { SuppliersController } from './suppliers.controller'
import { SuppliersService } from './suppliers.service'

// Suppliers, purchase orders, their receipts and what is paid for them (TDD_18 §2.7, Step 4B.5). The stock a receipt raises is written by
// InventoryService and the entries by LedgerService (the only writers of their ledgers); the database, audit and event-bus modules are the
// global ones of the app.
@Module({
  imports: [
    CompliancePlatformModule,
    CryptoPlatformModule,
    FiscalRuntimeModule,
    InventoryEngineModule,
    LedgerModule,
    TenancyModule
  ],
  controllers: [SuppliersController, PurchaseOrdersController, ExcludedSubjectPurchasesController],
  providers: [
    SuppliersService,
    PurchaseOrdersService,
    PurchaseReceivingService,
    ExcludedSubjectPurchasesService,
    PayablesService,
    SupplierPaymentsService,
    SupplierPaymentReturnsService
  ]
})
export class PurchasesModule {}
