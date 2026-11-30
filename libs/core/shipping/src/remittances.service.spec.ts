import { SurplusDecision, SurplusDecisionReason } from '@platform/core/domain'
import { ErrorCodes, HttpStatusCodes, PlatformException } from '@platform/core/errors'

import { RemittancesService } from './remittances.service'

// A surplus is decided by a person: the actor with no id (or an empty one) is refused BEFORE anything is read or written, and never becomes a decision of
// 'system'. The service is built with nothing behind it: reaching the database or the event bus would throw a different error and fail these.
describe('RemittancesService.decideSurplus: who decides', () => {
  const service = new RemittancesService({} as never, {} as never)
  const decide = (actor: { type: 'user'; id?: string }) =>
    service.decideSurplus(
      'store-1',
      'hold-1',
      SurplusDecision.APPROVE,
      SurplusDecisionReason.CARRIER_CONFIRMED,
      actor as never
    )

  it.each([
    ['no id', { type: 'user' as const }],
    ['an empty id', { type: 'user' as const, id: '' }]
  ])('refuses an actor with %s with a 403, without touching anything', async (_name, actor) => {
    const failure: unknown = await decide(actor).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PlatformException)
    expect(failure).toMatchObject({
      code: ErrorCodes.PERMISSION_DENIED,
      statusCode: HttpStatusCodes.FORBIDDEN
    })
  })
})
