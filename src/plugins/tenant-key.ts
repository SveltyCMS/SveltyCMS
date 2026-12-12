/**
 * @file src/plugins/tenant-key.ts
 * @description Canonical tenant key for plugin state and plugin settings rows.
 *
 * Plugin state (`plugin_states`) and encrypted settings (`plugin_settings`) are
 * keyed by a **string** tenant id. Single-tenant deployments leave
 * `locals.tenantId` null, and different call sites used to serialize that null
 * three different ways (`"default"`, `"global"`, and `String(null)` ⇒ `"null"`).
 * The result was four independent bugs: a toggle wrote a row the dispatcher did
 * not read, an admin save wrote `"null"` while search read `"default"`, and the
 * site layout read `"global"` — so a plugin could be "enabled" in the admin UI
 * and still be inert at runtime.
 *
 * Every plugin state/settings reader and writer must resolve the tenant through
 * this module so there is exactly one row per plugin per tenant.
 *
 * ### Features:
 * - Pure (safe for the client bundle and for the manifest generator)
 * - Maps a missing tenant to `"default"` — the convention the plugin registry
 *   already uses for hooks and collection gating
 * - Absorbs legacy `"null"` / `"undefined"` string keys written by the old
 *   `String(tenantId)` call site, so an existing install re-reads its rows
 */

/** Tenant key used when the deployment has no tenant bound on the request. */
export const DEFAULT_PLUGIN_TENANT = "default";

/**
 * Resolve the stored tenant key for plugin state and settings.
 *
 * A non-empty string is returned unchanged (real tenant ids are opaque). A
 * nullish value, an empty string, or a legacy `"null"`/`"undefined"` string
 * resolves to {@link DEFAULT_PLUGIN_TENANT}.
 */
export function resolvePluginTenantKey(tenantId: unknown): string {
  if (typeof tenantId === "string") {
    const trimmed = tenantId.trim();
    if (trimmed && trimmed !== "null" && trimmed !== "undefined") return trimmed;
  }
  return DEFAULT_PLUGIN_TENANT;
}
