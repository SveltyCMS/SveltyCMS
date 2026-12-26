/**
 * @file src/params/language.ts
 * @description SvelteKit route-parameter matcher for configured content languages.
 *
 * Dependency-free on purpose: SvelteKit 3 imports the params module with the raw
 * runtime loader during `vite build`, so it cannot resolve path aliases or stores.
 * The settings store pushes the configured languages via `setConfiguredLanguages()`.
 *
 * Features:
 * - Restricts `[language=language]` routes to configured `AVAILABLE_CONTENT_LANGUAGES`
 * - Prevents public site slugs (e.g. `/impressum`, `/privacy`) from matching `(app)/[language]`
 * - Falls back to `['en']` when nothing is configured
 */

const FALLBACK_LANGUAGES: readonly string[] = ["en"];

let configuredLanguages: readonly string[] | null = null;

/**
 * Push the deployment's configured content languages. Called by the public-env
 * store on hydration and by the server `reroute` hook so the build-time-importable
 * matcher stays dependency-free.
 *
 * Comparing by value keeps repeated sync calls allocation-free and, more
 * importantly, makes the call idempotent-safe: the matcher can be reset to the
 * fallback by another `initPublicEnv` with a partial settings payload, and the
 * next sync must restore the languages even when the source array is the same
 * reference.
 */
export function setConfiguredLanguages(languages: readonly string[] | null | undefined): void {
  if (!Array.isArray(languages) || languages.length === 0) {
    configuredLanguages = null;
    return;
  }
  if (
    configuredLanguages &&
    configuredLanguages.length === languages.length &&
    configuredLanguages.every((lang, index) => lang === languages[index])
  ) {
    return;
  }
  configuredLanguages = [...languages];
}

export const match = (param: string): boolean => {
  const languages = configuredLanguages ?? FALLBACK_LANGUAGES;
  return languages.includes(param);
};
