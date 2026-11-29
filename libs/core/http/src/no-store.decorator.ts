import { Header } from '@nestjs/common'

import { HttpCacheDirectives, HttpHeaders } from '@platform/core/errors'

// For the routes that answer with a token or with data of a person: no browser and no proxy may keep
// the response (RFC 6749 section 5.1 asks it of every response that carries a token). It only covers the
// answer of the handler: an error the handler throws gets the same header from the global exception filter
export const NoStore = (): MethodDecorator =>
  Header(HttpHeaders.CACHE_CONTROL, HttpCacheDirectives.NO_STORE)
