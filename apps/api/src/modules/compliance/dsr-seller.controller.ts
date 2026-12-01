import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common'

import { ApiRoutes } from '@platform/core/api'
import {
  type AuthenticatedUser,
  DsrSellerExportThrottle,
  DsrSellerLookupThrottle,
  Permissions
} from '@platform/core/auth'
import { CurrentUser } from '@platform/core/auth-module'
import {
  type CreateDsrSellerRequestBody,
  createDsrSellerRequestSchema,
  type DsrSellerApproveBody,
  dsrSellerApproveSchema,
  type DsrSellerDecisionBody,
  type DsrSellerRejectBody,
  dsrSellerRejectSchema,
  dsrSellerDecisionSchema,
  lowercasedUuidSchema,
  type SettleUnreadableSellerBody,
  settleUnreadableSellerSchema
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'
import { NoStore, RateLimit, ZodValidationPipe } from '@platform/core/http'
import type { AuthenticatedRequest } from '@platform/core/logger'

import {
  actorOf,
  CurrentOrganization,
  CurrentStore,
  NoTenantTransaction,
  RequirePermissions,
  type ResolvedTenant
} from '../tenancy'

import { type ListDsrSellerQuery, listDsrSellerQuerySchema } from './compliance.schemas'
import { type DsrSellerExportAnswer, DsrSellerExportService } from './dsr-seller-export.service'
import {
  DsrSellerIndexService,
  type SellerIndexMarkView,
  type SellerIndexStatusView
} from './dsr-seller-index.service'
import {
  type DsrSellerRequestPage,
  type DsrSellerRequestView,
  DsrSellerService
} from './dsr-seller.service'

interface Organization {
  id: string
}

const id = () => new ZodValidationPipe(lowercasedUuidSchema)

// The data requests of the sellers of the purchases from an excluded subject (Step 7.2, DSR-seller PR 2a). They belong to the ORGANIZATION: the
// organization is the guard's (the store of X-Store-Id only says which of its stores the caller acts in), every route asks for the permission of
// the purchases AND the one of the reviewers, and none is public (the public intake stays off). The opener of a request is not its approver.
@Controller()
export class DsrSellerController {
  constructor(
    private readonly requests: DsrSellerService,
    private readonly exports: DsrSellerExportService
  ) {}

  // The seller travels in the BODY (never a query or an address) and is hashed and dropped. Few a ten minutes per user: a person who guesses
  // numbers would learn who sold to the organization
  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @RateLimit(DsrSellerLookupThrottle)
  @Post(ApiRoutes.compliance.dsrSeller)
  @HttpCode(HttpStatusCodes.CREATED)
  create(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(createDsrSellerRequestSchema)) body: CreateDsrSellerRequestBody,
    @Req() req: AuthenticatedRequest
  ): Promise<DsrSellerRequestView> {
    return this.requests.create(organization.id, body, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Get(ApiRoutes.compliance.dsrSeller)
  list(
    @CurrentOrganization() organization: Organization,
    @Query(new ZodValidationPipe(listDsrSellerQuerySchema)) query: ListDsrSellerQuery
  ): Promise<DsrSellerRequestPage> {
    return this.requests.list(organization.id, query)
  }

  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Get(ApiRoutes.compliance.dsrSellerById(':id'))
  get(
    @CurrentOrganization() organization: Organization,
    @Param('id', id()) requestId: string
  ): Promise<DsrSellerRequestView> {
    return this.requests.get(organization.id, requestId)
  }

  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Post(ApiRoutes.compliance.dsrSellerApprove(':id'))
  @HttpCode(HttpStatusCodes.OK)
  approve(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) requestId: string,
    @Body(new ZodValidationPipe(dsrSellerApproveSchema)) body: DsrSellerApproveBody,
    @Req() req: AuthenticatedRequest
  ): Promise<DsrSellerRequestView> {
    return this.requests.approve(organization.id, requestId, body, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Post(ApiRoutes.compliance.dsrSellerReject(':id'))
  @HttpCode(HttpStatusCodes.OK)
  reject(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) requestId: string,
    @Body(new ZodValidationPipe(dsrSellerRejectSchema)) body: DsrSellerRejectBody,
    @Req() req: AuthenticatedRequest
  ): Promise<DsrSellerRequestView> {
    return this.requests.reject(organization.id, requestId, body, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Post(ApiRoutes.compliance.dsrSellerClose(':id'))
  @HttpCode(HttpStatusCodes.OK)
  close(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) requestId: string,
    @Body(new ZodValidationPipe(dsrSellerDecisionSchema)) body: DsrSellerDecisionBody,
    @Req() req: AuthenticatedRequest
  ): Promise<DsrSellerRequestView> {
    return this.requests.close(organization.id, requestId, body, actorOf(user, store, req))
  }

  // The signed link to the file of an approved request AND its password, in one answer that is never cached: the reviewer gives the password to the
  // seller by a channel other than the one that carries the link. A POST: it hands a secret over, so it is not a link anyone can follow or prefetch
  @RequirePermissions(Permissions.FINANCE_MANAGE_PURCHASES, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @RateLimit(DsrSellerExportThrottle)
  @NoTenantTransaction(
    'it asks the bucket for the file and signs a link: the read of the request is its own short context of the organization (inOrganizationTransaction)'
  )
  @Post(ApiRoutes.compliance.dsrSellerExportDownload(':id'))
  @HttpCode(HttpStatusCodes.OK)
  exportDownload(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) requestId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<DsrSellerExportAnswer> {
    return this.exports.download(organization.id, requestId, actorOf(user, store, req))
  }
}

// The sellers the nightly index cannot read: who may see them and decide them is who manages the fiscal documents (the person the alert tells)
// and reviews data requests.
@Controller()
export class DsrSellerIndexController {
  constructor(private readonly index: DsrSellerIndexService) {}

  @RequirePermissions(Permissions.FISCAL_MANAGE, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Get(ApiRoutes.compliance.dsrSellerIndex)
  status(@CurrentOrganization() organization: Organization): Promise<SellerIndexStatusView> {
    return this.index.status(organization.id)
  }

  @RequirePermissions(Permissions.FISCAL_MANAGE, Permissions.CUSTOMERS_DSR_REVIEW)
  @NoStore()
  @Post(ApiRoutes.compliance.dsrSellerIndexSettle(':purchaseId'))
  @HttpCode(HttpStatusCodes.OK)
  settle(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('purchaseId', id()) purchaseId: string,
    @Body(new ZodValidationPipe(settleUnreadableSellerSchema)) body: SettleUnreadableSellerBody,
    @Req() req: AuthenticatedRequest
  ): Promise<SellerIndexMarkView> {
    return this.index.settle(organization.id, purchaseId, body, actorOf(user, store, req))
  }
}
