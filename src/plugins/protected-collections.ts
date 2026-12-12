/**
 * @file src/plugins/protected-collections.ts
 * @description Collections an extension may never read or write, kept in a
 * dependency-free module so both the server sandbox and client-safe plugin code
 * can share one list.
 *
 * The sandbox enforces this set for capability-scoped queries. Plugin code that
 * builds its own allowlist (for example the public Site Search collection
 * filter) must apply the same set, otherwise an operator typo in a settings
 * field could expose `users` or `audit_logs` through a public endpoint.
 *
 * ### Features:
 * - Pure module (no `node:` built-ins) — safe to import from client-safe code
 * - One canonical list; `sandbox.ts` re-exports it for existing consumers
 */

/** Collections that plugins can NEVER access even if a manifest lists them. */
export const PROTECTED_COLLECTIONS: ReadonlySet<string> = new Set([
  "users",
  "sessions",
  "tokens",
  "roles",
  "system_settings",
  "private_settings",
  "audit_logs",
  "system_api_keys",
]);
