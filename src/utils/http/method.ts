/**
 * @file src/utils/http/method.ts
 * @description Allocation-free HTTP method normalization shared by the request
 * classifier, API dispatcher, authentication and endpoint authorization.
 *
 * ### Features:
 * - returns the caller's string unchanged when every character is already uppercase
 * - allocates a single `toUpperCase()` result only for lower/mixed-case probes
 * - neutral module: no imports, safe for the databases layer (no hooks/Paraglide pull-in)
 */

/**
 * Uppercase an HTTP method.
 *
 * Real clients send uppercase verbs, so the hot branch is a scan that allocates
 * nothing and returns the same string. Hand-written probes (`get`, `Post`) still
 * normalize before they reach the lookup tables.
 */
export function normalizeHttpMethod(method: string): string {
  for (let i = 0; i < method.length; i++) {
    const code = method.charCodeAt(i);
    if (code >= 97 && code <= 122) return method.toUpperCase();
  }
  return method;
}
