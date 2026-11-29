import { AppRoles } from '@platform/core/config'

// Whether a process of this role only ENQUEUES: its connections of the queues keep no offline queue, so an `add` while Redis is down fails
// at once (and the global filter answers 503) instead of waiting for Redis. Only the api. The worker consumes with blocking connections that
// have to survive a restart of Redis, and any role that is not the api is left as BullMQ makes it. A pure function, apart from the env, so
// that its two answers have a test (queue-producer-role.spec.ts pins that queues-platform.module.ts calls it with the role of the env).
export function producerOnlyFor(role: string): boolean {
  return role === AppRoles.API
}
