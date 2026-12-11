/**
 * @file src/params/index.ts
 * @description SvelteKit route-parameter matcher registry.
 *
 * SvelteKit 3 resolves `files.params` to a single module exporting a `params`
 * object. Each entry must be a Standard Schema; `defineParams` normalizes a
 * function that returns the parsed param (or `undefined` for "no match") into
 * one. Without this file, `(app)/[language=language]` fails to build with
 * `param_matcher_missing`; without `defineParams`, every request 500s because
 * the runtime calls `matcher['~standard'].validate`.
 */

import { defineParams } from "@sveltejs/kit/params";
import { match as languageMatch } from "./language.ts";

export const params = defineParams({
  // Returning the param means "match"; `undefined` means "does not match".
  language: (param: string) => (languageMatch(param) ? param : undefined),
});
