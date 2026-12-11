/**
 * @file src/params/index.ts
 * @description SvelteKit route-parameter matcher registry.
 *
 * SvelteKit 3 resolves `files.params` to a single module exporting a `params`
 * object (the per-file directory convention was replaced). Without this file the
 * route `(app)/[language=language]` fails to build with `param_matcher_missing`.
 */

import { match as language } from "./language.ts";

export const params = { language };
