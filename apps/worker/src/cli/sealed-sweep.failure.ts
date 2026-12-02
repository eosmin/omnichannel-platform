import { errorName } from '@platform/core/errors'

// The codes of Prisma, of Postgres (SQLSTATE) and of a socket, and nothing else: they say what failed and carry no data
const CLIENT_CODE = /^(P\d{4}|[0-9][0-9A-Z]{4}|E[A-Z]{3,14})$/

// A failure as the command prints it: never the message, which may carry the row the database refused or a URL with its password
export function describeFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && CLIENT_CODE.test(code)
    ? `${errorName(error)} ${code}`
    : errorName(error)
}
