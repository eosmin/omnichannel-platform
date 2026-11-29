import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res
} from '@nestjs/common'
import type { Response } from 'express'

import { ApiRoutes } from '@platform/core/api'
import {
  type AuthenticatedUser,
  EnumerationIpThrottle,
  type Permission,
  Permissions,
  UserRateLimits
} from '@platform/core/auth'
import { CurrentUser } from '@platform/core/auth-module'
import { CustomerErasureService, type ErasureView } from '@platform/core/customer-erasure'
import {
  CHANNEL_ANONYMITY,
  type ChannelAnonymitySource,
  type CursorPage
} from '@platform/core/domain'
import { HttpStatusCodes } from '@platform/core/errors'
import { NoStore, RateLimit, UserRateLimit, ZodValidationPipe } from '@platform/core/http'
import type { AuthenticatedRequest } from '@platform/core/logger'
import {
  type ConversationPage,
  ConversationsService,
  type CustomersExportFilters,
  customersExportFiltersSchema,
  type ListConversationsQuery,
  listConversationsQuerySchema,
  invalidInput,
  viewerOf
} from '@platform/core/messaging'
import { ExportFormats, ExportTypes } from '@platform/core/queues'

import {
  type WithAnonymous,
  withAnonymousIdentities,
  type WithAnonymousIdentities,
  withAnonymousCustomers,
  withAnonymousPage,
  type WithAnonymousPage
} from '../channel-registry'
import { ExportsService, type ExportView } from '../exports'
import {
  actorOf,
  CurrentPermissions,
  CurrentStore,
  RequirePermissions,
  type ResolvedTenant
} from '../tenancy'

import { AddressesService } from './addresses.service'
import { type CautionView, CustomerCautionService } from './customer-caution.service'
import { CustomerMediaService } from './customer-media.service'
import type { GalleryPage } from './customer-media.views'
import { CustomerMergePreviewService, type MergePreview } from './customer-merge-preview.service'
import { CustomerMergeService } from './customer-merge.service'
import { CustomerOrdersService, type CustomerOrdersPage } from './customer-orders.service'
import { CustomerTagsService } from './customer-tags.service'
import { CustomerTimelineService, type TimelinePage } from './customer-timeline.service'
import {
  type AttachTagBody,
  attachTagSchema,
  type CreateAddressBody,
  createAddressSchema,
  type CreateCustomerBody,
  createCustomerSchema,
  type CreateNoteBody,
  createNoteSchema,
  type SetCautionBody,
  setCautionSchema,
  idSchema,
  type LinkIdentityBody,
  linkIdentitySchema,
  type ListCustomersQuery,
  listCustomersQuerySchema,
  type ListNotesQuery,
  listNotesQuerySchema,
  type ListMediaQuery,
  listMediaQuerySchema,
  type ListCustomerOrdersQuery,
  listCustomerOrdersQuerySchema,
  type ListTimelineQuery,
  listTimelineQuerySchema,
  type MergePreviewQuery,
  mergePreviewQuerySchema,
  type MergeCustomersBody,
  mergeCustomersSchema,
  type UnmergeCustomersBody,
  unmergeCustomersSchema,
  type UpdateAddressBody,
  updateAddressSchema,
  type UpdateCustomerBody,
  updateCustomerSchema
} from './customers.schemas'
import { CustomersService } from './customers.service'
import type {
  AddressView,
  CreatedCustomer,
  CustomerDetail,
  CustomerPage,
  IdentityView,
  TagView
} from './customers.views'
import { IdentitiesService } from './identities.service'
import { type NoteView, NotesService } from './notes.service'

const id = () => new ZodValidationPipe(idSchema)

// The customers of the store in X-Store-Id
@Controller()
export class CustomersController {
  constructor(
    private readonly customers: CustomersService,
    private readonly identities: IdentitiesService,
    private readonly addresses: AddressesService,
    private readonly notes: NotesService,
    private readonly caution: CustomerCautionService,
    private readonly erasure: CustomerErasureService,
    private readonly tags: CustomerTagsService,
    private readonly merges: CustomerMergeService,
    private readonly mergePreviews: CustomerMergePreviewService,
    private readonly timeline: CustomerTimelineService,
    private readonly customerOrders: CustomerOrdersService,
    private readonly gallery: CustomerMediaService,
    private readonly conversations: ConversationsService,
    private readonly exports: ExportsService,
    @Inject(CHANNEL_ANONYMITY) private readonly anonymity: ChannelAnonymitySource
  ) {}

  // Declared before `:id`, or "export" would be read as an id. The file is made in the background:
  // the answer is the export to follow in the exports center.
  @RequirePermissions(Permissions.CUSTOMERS_EXPORT)
  @NoStore()
  @Get(ApiRoutes.customers.export)
  @HttpCode(HttpStatusCodes.ACCEPTED)
  requestExport(
    @CurrentStore() store: { id: string },
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodValidationPipe(customersExportFiltersSchema)) filters: CustomersExportFilters
  ): Promise<ExportView> {
    return this.exports.request({
      storeId: store.id,
      userId: user.id,
      type: ExportTypes.CUSTOMERS,
      format: ExportFormats.CSV,
      filters
    })
  }

  @RateLimit(EnumerationIpThrottle)
  @UserRateLimit(UserRateLimits.CUSTOMER_LIST)
  @RequirePermissions(Permissions.CUSTOMERS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.list)
  list(
    @CurrentStore() store: { id: string },
    @Query(new ZodValidationPipe(listCustomersQuerySchema)) query: ListCustomersQuery
  ): Promise<CustomerPage> {
    return this.customers.list(store.id, query)
  }

  @RequirePermissions(Permissions.CUSTOMERS_CREATE)
  @NoStore()
  @Post(ApiRoutes.customers.list)
  @HttpCode(HttpStatusCodes.CREATED)
  create(
    @CurrentStore() store: { id: string },
    @CurrentPermissions() permissions: readonly Permission[],
    @Body(new ZodValidationPipe(createCustomerSchema)) body: CreateCustomerBody
  ): Promise<WithAnonymousIdentities<CreatedCustomer>> {
    return this.customers
      .create(store.id, body, permissions.includes(Permissions.CUSTOMERS_VIEW))
      .then(created => withAnonymousIdentities(this.anonymity, created))
  }

  @RequirePermissions(Permissions.CUSTOMERS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.byId(':id'))
  get(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string
  ): Promise<WithAnonymousIdentities<CustomerDetail>> {
    return this.customers
      .get(store.id, customerId)
      .then(customer => withAnonymousIdentities(this.anonymity, customer))
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Patch(ApiRoutes.customers.byId(':id'))
  update(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(updateCustomerSchema)) body: UpdateCustomerBody
  ): Promise<WithAnonymousIdentities<CustomerDetail>> {
    return this.customers
      .update(store.id, customerId, body)
      .then(customer => withAnonymousIdentities(this.anonymity, customer))
  }

  // The caution flag informs and never blocks (TDD_17 §4.16). Its own permission: whoever edits a customer
  // does not flag it by that.
  @RequirePermissions(Permissions.CUSTOMERS_FLAG_CAUTION)
  @NoStore()
  @Put(ApiRoutes.customers.caution(':id'))
  setCaution(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(setCautionSchema)) body: SetCautionBody,
    @Req() req: AuthenticatedRequest
  ): Promise<CautionView> {
    return this.caution.set(store.id, customerId, body, actorOf(user, store, req))
  }

  // Erases the personal data of the customer (TDD_05 §10.3): irreversible, so it has its own permission, which is not
  // `customers:delete`. Erasing a customer already erased answers the same and changes nothing.
  @RequirePermissions(Permissions.CUSTOMERS_ERASE)
  @NoStore()
  @Post(ApiRoutes.customers.erasure(':id'))
  @HttpCode(HttpStatusCodes.OK)
  erase(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) customerId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<ErasureView> {
    return this.erasure.erase(store.id, customerId, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.CUSTOMERS_FLAG_CAUTION)
  @NoStore()
  @Delete(ApiRoutes.customers.caution(':id'))
  clearCaution(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) customerId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<CautionView> {
    return this.caution.clear(store.id, customerId, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.CUSTOMERS_DELETE)
  @NoStore()
  @Delete(ApiRoutes.customers.byId(':id'))
  @HttpCode(HttpStatusCodes.NO_CONTENT)
  async remove(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) customerId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<void> {
    await this.customers.remove(store.id, customerId, actorOf(user, store, req))
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Post(ApiRoutes.customers.identities(':id'))
  @HttpCode(HttpStatusCodes.CREATED)
  async linkIdentity(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(linkIdentitySchema)) body: LinkIdentityBody,
    @Res({ passthrough: true }) res: Response
  ): Promise<WithAnonymous<IdentityView>> {
    const { identity, created } = await this.identities.link(store.id, customerId, body)
    // 201 for a new identity, 200 for the one the customer already had
    if (!created) res.status(HttpStatusCodes.OK)
    return withAnonymousCustomers(this.anonymity, identity)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Delete(ApiRoutes.customers.identityById(':id', ':identityId'))
  @HttpCode(HttpStatusCodes.NO_CONTENT)
  async unlinkIdentity(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Param('identityId', id()) identityId: string
  ): Promise<void> {
    await this.identities.unlink(store.id, customerId, identityId)
  }

  @RequirePermissions(Permissions.CUSTOMERS_MERGE)
  @NoStore()
  @Post(ApiRoutes.customers.merge(':id'))
  @HttpCode(HttpStatusCodes.OK)
  merge(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) survivorId: string,
    @Body(new ZodValidationPipe(mergeCustomersSchema)) body: MergeCustomersBody,
    @Req() req: AuthenticatedRequest
  ): Promise<WithAnonymousIdentities<CustomerDetail>> {
    return this.merges
      .merge(store.id, survivorId, body, actorOf(user, store, req))
      .then(customer => withAnonymousIdentities(this.anonymity, customer))
  }

  @RequirePermissions(Permissions.CUSTOMERS_MERGE)
  @NoStore()
  @Post(ApiRoutes.customers.unmerge(':id'))
  @HttpCode(HttpStatusCodes.OK)
  unmerge(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) survivorId: string,
    @Body(new ZodValidationPipe(unmergeCustomersSchema)) body: UnmergeCustomersBody,
    @Req() req: AuthenticatedRequest
  ): Promise<WithAnonymousIdentities<CustomerDetail>> {
    return this.merges
      .unmerge(store.id, survivorId, body.mergeId, actorOf(user, store, req))
      .then(customer => withAnonymousIdentities(this.anonymity, customer))
  }

  // What a merge would do, for the confirmation step of the dialog. Declared with the merge routes.
  @RequirePermissions(Permissions.CUSTOMERS_MERGE)
  @NoStore()
  @Get(ApiRoutes.customers.mergePreview(':id'))
  mergePreview(
    @CurrentStore() store: { id: string },
    @CurrentPermissions() held: readonly Permission[],
    @Param('id', id()) survivorId: string,
    @Query(new ZodValidationPipe(mergePreviewQuerySchema)) query: MergePreviewQuery
  ): Promise<MergePreview> {
    return this.mergePreviews.preview(
      store.id,
      survivorId,
      query.absorbedId,
      held.includes(Permissions.ORDERS_VIEW)
    )
  }

  // Conversations, orders, notes and merges of the customer. The conversations follow the visibility of
  // the inbox, so a viewer without CONVERSATIONS_VIEW gets the rest only; the orders need ORDERS_VIEW.
  @RequirePermissions(Permissions.CUSTOMERS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.timeline(':id'))
  listTimeline(
    @CurrentStore() store: { id: string },
    @CurrentUser() user: AuthenticatedUser,
    @CurrentPermissions() held: readonly Permission[],
    @Param('id', id()) customerId: string,
    @Query(new ZodValidationPipe(listTimelineQuerySchema)) query: ListTimelineQuery
  ): Promise<TimelinePage> {
    return this.timeline.list(store.id, customerId, query, viewerOf(user.id, held))
  }

  // The orders of the customer with the figures of the profile. The orders have their own permission,
  // and the notes of an order never come with them.
  @RequirePermissions(Permissions.CUSTOMERS_VIEW, Permissions.ORDERS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.orders(':id'))
  listOrders(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Query(new ZodValidationPipe(listCustomerOrdersQuerySchema)) query: ListCustomerOrdersQuery
  ): Promise<CustomerOrdersPage> {
    return this.customerOrders.list(store.id, customerId, query)
  }

  // The gallery of the customer: the files that came in or went out in the conversations the viewer
  // may open, clean ones only, with the count of each tab. Opening a file asks `GET /media/:id` for its signed link.
  @RequirePermissions(Permissions.CUSTOMERS_VIEW, Permissions.MEDIA_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.media(':id'))
  listMedia(
    @CurrentStore() store: { id: string },
    @CurrentUser() user: AuthenticatedUser,
    @CurrentPermissions() held: readonly Permission[],
    @Param('id', id()) customerId: string,
    @Query(new ZodValidationPipe(listMediaQuerySchema)) query: ListMediaQuery
  ): Promise<GalleryPage> {
    return this.gallery.list(store.id, customerId, query, viewerOf(user.id, held))
  }

  // The same page as GET /conversations, for one customer
  @RequirePermissions(Permissions.CUSTOMERS_VIEW, Permissions.CONVERSATIONS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.conversations(':id'))
  async listConversations(
    @CurrentStore() store: { id: string },
    @CurrentUser() user: AuthenticatedUser,
    @CurrentPermissions() held: readonly Permission[],
    @Param('id', id()) customerId: string,
    @Query(new ZodValidationPipe(listConversationsQuerySchema)) query: ListConversationsQuery
  ): Promise<WithAnonymousPage<ConversationPage>> {
    // The counts are the business of GET /conversations; this route answers pages only
    if (query.countsOnly) throw invalidInput('countsOnly is not a filter of this route')
    // 404 for a customer that is not in this store, not an empty page
    await this.timeline.requireCustomer(store.id, customerId)
    return withAnonymousPage(
      this.anonymity,
      await this.conversations.list(store.id, query, viewerOf(user.id, held), customerId)
    )
  }

  @RequirePermissions(Permissions.CUSTOMERS_VIEW)
  @NoStore()
  @Get(ApiRoutes.customers.notes(':id'))
  listNotes(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Query(new ZodValidationPipe(listNotesQuerySchema)) query: ListNotesQuery
  ): Promise<CursorPage<NoteView>> {
    return this.notes.list(store.id, customerId, query)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Post(ApiRoutes.customers.notes(':id'))
  @HttpCode(HttpStatusCodes.CREATED)
  createNote(
    @CurrentStore() store: { id: string },
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(createNoteSchema)) body: CreateNoteBody
  ): Promise<NoteView> {
    return this.notes.create(store.id, customerId, user.id, body)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Delete(ApiRoutes.customers.noteById(':id', ':noteId'))
  @HttpCode(HttpStatusCodes.NO_CONTENT)
  async removeNote(
    @CurrentStore() store: ResolvedTenant['store'],
    @CurrentUser() user: AuthenticatedUser,
    @CurrentPermissions() held: readonly Permission[],
    @Param('id', id()) customerId: string,
    @Param('noteId', id()) noteId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<void> {
    await this.notes.remove(store.id, customerId, noteId, actorOf(user, store, req), held)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Post(ApiRoutes.customers.addresses(':id'))
  @HttpCode(HttpStatusCodes.CREATED)
  createAddress(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(createAddressSchema)) body: CreateAddressBody
  ): Promise<AddressView> {
    return this.addresses.create(store.id, customerId, body)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Patch(ApiRoutes.customers.addressById(':id', ':addressId'))
  updateAddress(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Param('addressId', id()) addressId: string,
    @Body(new ZodValidationPipe(updateAddressSchema)) body: UpdateAddressBody
  ): Promise<AddressView> {
    return this.addresses.update(store.id, customerId, addressId, body)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Delete(ApiRoutes.customers.addressById(':id', ':addressId'))
  @HttpCode(HttpStatusCodes.NO_CONTENT)
  async removeAddress(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Param('addressId', id()) addressId: string
  ): Promise<void> {
    await this.addresses.remove(store.id, customerId, addressId)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Post(ApiRoutes.customers.tags(':id'))
  @HttpCode(HttpStatusCodes.OK)
  attachTag(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Body(new ZodValidationPipe(attachTagSchema)) body: AttachTagBody
  ): Promise<TagView[]> {
    return this.tags.attach(store.id, customerId, body.tagId)
  }

  @RequirePermissions(Permissions.CUSTOMERS_EDIT)
  @NoStore()
  @Delete(ApiRoutes.customers.tagById(':id', ':tagId'))
  @HttpCode(HttpStatusCodes.NO_CONTENT)
  async detachTag(
    @CurrentStore() store: { id: string },
    @Param('id', id()) customerId: string,
    @Param('tagId', id()) tagId: string
  ): Promise<void> {
    await this.tags.detach(store.id, customerId, tagId)
  }
}
