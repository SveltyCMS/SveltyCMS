/**
 * @file src/utils/system-collections.ts
 * @description Canonical registry of protected system collections that must never be deleted or renamed via builder paths.
 */

/** Deduplicated union of all system collection names from content-sync-service, content-package-service, tenant-service, drizzle-sql-helpers, and engine.server. */
export const SYSTEM_COLLECTION_NAMES = new Set([
  "users",
  "sessions",
  "tokens",
  "apikeys",
  "api_keys",
  "secrets",
  "auth_users",
  "auth_sessions",
  "auth_tokens",
  "password_resets",
  "login_attempts",
  "audit_logs",
  "content_sync_channels",
  "content_sync_jobs",
]);

/** Check if a collection name or path refers to a protected system collection. */
export function isSystemCollection(nameOrPath: string): boolean {
  // Strip leading slash and normalize for comparison (e.g., "/users" → "users")
  const normalized = String(nameOrPath).replace(/^\//, "").toLowerCase();

  return SYSTEM_COLLECTION_NAMES.has(normalized);
}
