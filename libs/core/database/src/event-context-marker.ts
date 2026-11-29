// Marks a handler of a domain event that needs no tenant context of its own (RLS phase 6), and says why. It does nothing at runtime:
// the static spec of the listeners (listeners-event-context.spec.ts) reads it as the alternative to @InEventStore / @InEventOrganization.
// The legitimate reason: the handler reads no table (it only publishes to a socket room or drops a Redis key), or its only read is
// made by another object that opens a context of its own, which the reason names. A handler that opens its context in its body does not
// need the marker, and one that reads a table without a context does not belong here: wrap it. The reason is mandatory so that each exemption can be reviewed.
export function EventContextNotNeeded(reason: string) {
  if (reason.trim() === '') {
    throw new Error('EventContextNotNeeded needs a reason')
  }
  return <F extends (payload: never) => unknown>(
    _target: object,
    _key: string | symbol,
    _descriptor: TypedPropertyDescriptor<F>
  ): void => undefined
}

// Marks a handler of a domain event whose database work is done by ANOTHER object that opens the context of the store or of the organization
// itself, once for each step (so that no transaction stays open while the handler waits for a provider, an e-mail or a retry), and says which and
// why. It does nothing at runtime. The static spec reads it as the third way to be covered: the reason must not be empty, the handler (and
// the methods of its class that it calls through `this.`) must call a method of an object it holds (`this.effects.follow(`), and neither may read
// a table itself. That the object really opens a context is for the reviewer, which is why the reason names it.
export function EventContextDelegated(reason: string) {
  if (reason.trim() === '') {
    throw new Error('EventContextDelegated needs a reason')
  }
  return <F extends (payload: never) => unknown>(
    _target: object,
    _key: string | symbol,
    _descriptor: TypedPropertyDescriptor<F>
  ): void => undefined
}
