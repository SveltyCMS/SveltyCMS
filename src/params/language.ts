/**
 * @file src/params/language.ts
 * @description SvelteKit route parameter matcher for configured content languages.
 *
 * Features:
 * - Restricts `[language=language]` routes to configured `AVAILABLE_CONTENT_LANGUAGES`
 * - Prevents public site slugs (e.g. `/impressum`, `/privacy`) from matching `(app)/[language]`
 */

import { publicEnv } from "@src/stores/global-settings.svelte";

export const match = (param: string): boolean => {
  const configured = publicEnv?.AVAILABLE_CONTENT_LANGUAGES;
  const languages = Array.isArray(configured) && configured.length > 0 ? configured : ["en"];
  return languages.includes(param);
};
