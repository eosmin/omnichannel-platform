import { webEnv } from './env'
import { serverApiUrlOf } from './server-env-schema'

// The address the server of the web app calls the api at. Read at each call, so that it is the one of the running container
export const serverApiUrl = (): string =>
  serverApiUrlOf({ API_INTERNAL_URL: process.env.API_INTERNAL_URL }, webEnv.NEXT_PUBLIC_API_URL)
