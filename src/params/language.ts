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
 * store on hydration so the build-time-importable matcher stays dependency-free.
 */
export function setConfiguredLanguages(languages: readonly string[] | null | undefined): void {
  configuredLanguages = Array.isArray(languages) && languages.length > 0 ? [...languages] : null;
}

export const match = (param: string): boolean => {
  const languages = configuredLanguages ?? FALLBACK_LANGUAGES;
  return languages.includes(param);
};
