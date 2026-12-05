/**
 * @file src/utils/security/csrf-constants.ts
 * @description Client-safe CSRF cookie/header names.
 *
 * Kept separate from `csrf-utils.ts` so UI/server-utility modules can share the
 * names without pulling `node:crypto` or the server config into a client chunk.
 */

export const CSRF_TOKEN_COOKIE_NAME = "csrf_token";
export const CSRF_TOKEN_HEADER = "X-CSRF-Token";
export const CSRF_BINDING_COOKIE_NAME = "csrf_binding";
