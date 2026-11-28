import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common'
import { z } from 'zod'

import { ApiRoutes } from '@platform/core/api'
import { type AuthenticatedUser, Permissions } from '@platform/core/auth'
import { CurrentUser } from '@platform/core/auth-module'
import {
  type EndFiscalContingencyBody,
  endFiscalContingencySchema,
  type EnterFiscalContingencyBody,
  enterFiscalContingencySchema,
  fiscalIdSchema,
  FiscalLimits,
  queryIntSchema
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'
import { NoStore, ZodValidationPipe } from '@platform/core/http'
import type { AuthenticatedRequest } from '@platform/core/logger'
import {
  type FiscalBatchReport,
  FiscalBatchService,
  FiscalContingencyService,
  type FiscalContingencyView
} from '@platform/fiscal/runtime'

import {
  actorOf,
  CurrentOrganization,
  CurrentStore,
  NoTenantTransaction,
  RequirePermissions,
  type ResolvedTenant
} from '../tenancy'

type Store = ResolvedTenant['store']
interface Organization {
  id: string
}

const listQuerySchema = z.object({
  limit: queryIntSchema(1, FiscalLimits.LIST_MAX_PAGE_SIZE).default(FiscalLimits.LIST_PAGE_SIZE)
})

// The contingency of the issuer of the organization (Step 4B.7c-7, TDD_18 §8.3): the time the authority cannot be reached and documents are
// made in the deferred model. Organization-scoped like the rest of the fiscal documents, read from the store of X-Store-Id. No route
// carries a document, a receiver or an answer of the authority: the views are states and counts.
@Controller()
export class FiscalContingencyController {
  constructor(
    private readonly contingencies: FiscalContingencyService,
    private readonly batches: FiscalBatchService
  ) {}

  // The open contingency, or null
  @RequirePermissions(Permissions.FISCAL_VIEW)
  @NoStore()
  @Get(ApiRoutes.fiscal.contingency.current)
  async current(
    @CurrentOrganization() organization: Organization
  ): Promise<{ data: FiscalContingencyView | null }> {
    return { data: await this.contingencies.current(organization.id) }
  }

  @RequirePermissions(Permissions.FISCAL_VIEW)
  @NoStore()
  @Get(ApiRoutes.fiscal.contingency.list)
  async list(
    @CurrentOrganization() organization: Organization,
    @Query(new ZodValidationPipe(listQuerySchema)) query: z.output<typeof listQuerySchema>
  ): Promise<{ data: FiscalContingencyView[] }> {
    return { data: await this.contingencies.list(organization.id, query.limit) }
  }

  @RequirePermissions(Permissions.FISCAL_MANAGE)
  @NoStore()
  @Post(ApiRoutes.fiscal.contingency.current)
  @HttpCode(HttpStatusCodes.CREATED)
  async enter(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: Store,
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(enterFiscalContingencySchema)) body: EnterFiscalContingencyBody,
    @Req() req: AuthenticatedRequest
  ): Promise<{ data: FiscalContingencyView }> {
    return {
      data: await this.contingencies.enter(organization.id, body, actorOf(user, store, req))
    }
  }

  @RequirePermissions(Permissions.FISCAL_MANAGE)
  @NoStore()
  @Post(ApiRoutes.fiscal.contingency.end)
  @HttpCode(HttpStatusCodes.OK)
  async end(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: Store,
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(endFiscalContingencySchema)) body: EndFiscalContingencyBody,
    @Req() req: AuthenticatedRequest
  ): Promise<{ data: FiscalContingencyView }> {
    return {
      data: await this.contingencies.end(organization.id, body, actorOf(user, store, req))
    }
  }

  // An ended contingency whose event was not taken is reported again
  @RequirePermissions(Permissions.FISCAL_MANAGE)
  @NoStore()
  @Post(ApiRoutes.fiscal.contingency.report(':id'))
  @HttpCode(HttpStatusCodes.OK)
  async reportAgain(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: Store,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ZodValidationPipe(fiscalIdSchema)) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ data: FiscalContingencyView }> {
    return {
      data: await this.contingencies.reportAgain(organization.id, id, actorOf(user, store, req))
    }
  }

  // A person gives up the report of an ended contingency that cannot go through: its documents go out the normal way
  @RequirePermissions(Permissions.FISCAL_MANAGE)
  @NoStore()
  @Post(ApiRoutes.fiscal.contingency.abandon(':id'))
  @HttpCode(HttpStatusCodes.OK)
  async abandon(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: Store,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ZodValidationPipe(fiscalIdSchema)) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ data: FiscalContingencyView }> {
    return {
      data: await this.contingencies.abandon(organization.id, id, actorOf(user, store, req))
    }
  }

  // A lot of a reported contingency with what became of each document, for the person and their accountant (never a receiver or a payload)
  @RequirePermissions(Permissions.FISCAL_VIEW)
  @NoStore()
  @Get(ApiRoutes.fiscal.contingency.batch(':id'))
  async batch(
    @CurrentOrganization() organization: Organization,
    @Param('id', new ZodValidationPipe(fiscalIdSchema)) id: string
  ): Promise<{ data: FiscalBatchReport }> {
    return { data: await this.batches.report(organization.id, id) }
  }

  // A person gives a lot up as an incident (D16-B): the authority is asked a last time what it holds, the documents it holds are accepted and the
  // rest are refused with a way out; 409 `authority_unreachable` changes nothing
  @RequirePermissions(Permissions.FISCAL_MANAGE)
  @NoStore()
  @NoTenantTransaction(
    'asks the authority what it holds of the lot (one call for the lot and one for each document it did not answer for) before it changes anything: the service opens a short context of the organization for each step, and the authority is never reached inside one'
  )
  @Post(ApiRoutes.fiscal.contingency.batchAbandon(':id'))
  @HttpCode(HttpStatusCodes.OK)
  async abandonBatch(
    @CurrentOrganization() organization: Organization,
    @CurrentStore() store: Store,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ZodValidationPipe(fiscalIdSchema)) id: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ data: FiscalBatchReport }> {
    return {
      data: await this.batches.abandon(organization.id, id, actorOf(user, store, req))
    }
  }
}
