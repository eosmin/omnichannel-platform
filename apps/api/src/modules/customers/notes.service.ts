import { Injectable } from '@nestjs/common'

import { AuditAction } from '@platform/core/audit'
import { AuditService } from '@platform/core/audit-module'
import { type Permission, Permissions } from '@platform/core/auth'
import { PrismaService } from '@platform/core/database'
import type { CursorPage } from '@platform/core/domain'
import {
  ErrorCodes,
  HttpStatusCodes,
  resourceNotFound,
  PlatformException
} from '@platform/core/errors'
import { lockCustomerForWrite } from '@platform/core/messaging'

import type { Actor } from '../tenancy'

import type { CreateNoteBody } from './customers.schemas'
import { encodeCursor, type ListCursor } from './list-cursor'

export interface NoteView {
  id: string
  authorId: string
  content: string
  createdAt: Date
}

const NOTE_SELECT = { id: true, authorId: true, content: true, createdAt: true } as const

@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService
  ) {}

  async list(
    storeId: string,
    customerId: string,
    query: { cursor?: ListCursor | undefined; limit: number }
  ): Promise<CursorPage<NoteView>> {
    const customer = await this.prisma.client.customer.findFirst({
      where: { id: customerId, storeId, mergedIntoId: null },
      select: { id: true }
    })
    if (customer === null) throw resourceNotFound('customer')
    const { cursor, limit } = query
    const rows = await this.prisma.client.customerNote.findMany({
      where: {
        customerId,
        // Strictly after the last row of the previous page in (date, id) order
        ...(cursor === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } }
              ]
            })
      },
      select: NOTE_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1
    })
    const hasMore = rows.length > limit
    const data = hasMore ? rows.slice(0, limit) : rows
    const last = data.at(-1)
    return {
      data,
      nextCursor:
        hasMore && last !== undefined
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
      hasMore
    }
  }

  create(
    storeId: string,
    customerId: string,
    authorId: string,
    body: CreateNoteBody
  ): Promise<NoteView> {
    return this.prisma.transaction(async tx => {
      await lockCustomerForWrite(tx, storeId, customerId)
      return tx.customerNote.create({
        data: { customerId, authorId, content: body.content },
        select: NOTE_SELECT
      })
    })
  }

  // Notes are the team's record about a customer: a note is deleted by who wrote it or by who may
  // delete customers, and the deletion is audited
  async remove(
    storeId: string,
    customerId: string,
    noteId: string,
    actor: Actor,
    held: readonly Permission[]
  ): Promise<void> {
    await this.prisma.transaction(async tx => {
      await lockCustomerForWrite(tx, storeId, customerId)
      const note = await tx.customerNote.findFirst({
        where: { id: noteId, customerId },
        select: { id: true, authorId: true }
      })
      if (note === null) throw resourceNotFound('note')
      if (note.authorId !== actor.userId && !held.includes(Permissions.CUSTOMERS_DELETE)) {
        throw new PlatformException(
          ErrorCodes.PERMISSION_DENIED,
          'a note is deleted by its author or by who may delete customers',
          HttpStatusCodes.FORBIDDEN
        )
      }
      await tx.customerNote.delete({ where: { id: noteId } })
    })
    this.audit.log({
      action: AuditAction.CUSTOMER_NOTE_DELETED,
      actor: { userId: actor.userId },
      storeId,
      resourceType: 'customer',
      resourceId: customerId,
      metadata: { noteId },
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent
    })
  }
}
