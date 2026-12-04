import { z } from 'zod'

// What the server of the web app reads when it runs, never the browser: the build writes none of it into a bundle. Apart from
// env-schema.ts so that no page pays its weight
export const webServerEnvSchema = z.object({
  // Where that server reaches the api when the public address is out of its reach (a network of the server with no way out).
  // Unset or empty, it calls the public one
  API_INTERNAL_URL: z.preprocess(
    value => (value === '' ? undefined : value),
    z.url({ protocol: /^https?$/ }).optional()
  )
})

export function serverApiUrlOf(
  source: Record<string, string | undefined>,
  publicUrl: string
): string {
  const result = webServerEnvSchema.safeParse(source)
  if (!result.success) {
    throw new Error(`Invalid web environment variables:\n${z.prettifyError(result.error)}`)
  }
  // The path that follows brings its own slash
  return result.data.API_INTERNAL_URL?.replace(/\/+$/, '') ?? publicUrl
}
