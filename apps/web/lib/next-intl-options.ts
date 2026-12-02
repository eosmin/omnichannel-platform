import type createNextIntlPlugin from 'next-intl/plugin'

type PluginOptions = Exclude<Parameters<typeof createNextIntlPlugin>[0], string | undefined>

// The production build compiles the messages, so the browser does not carry the ICU parser (the
// script budgets of apps/web-e2e/lighthouse). Only the build: compiled, a call that leaves out an
// argument reports nothing, so development and the specs keep the parser. It writes "undefined" or
// "NaN"; a date or time left out shows today, and a plural or select takes its `other` branch.
// `t.raw` does not work compiled. `pnpm validate:translations` holds both to the same words.
export function nextIntlOptions(isProductionBuild: boolean): PluginOptions {
  return isProductionBuild
    ? {
        experimental: {
          messages: { path: './messages', format: 'json', locales: 'infer', precompile: true }
        }
      }
    : {}
}
