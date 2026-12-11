/**
 * @file src/routes/api/[...path]/endpoint-permissions.ts
 * @description Single source of truth for the fail-closed namespace → permission
 * mapping used by the API dispatcher. The OpenAPI service imports it to publish
 * the complete namespace inventory (documented + undocumented).
 *
 * ### Features:
 * - Method-aware capabilities (read vs write) for every API namespace
 * - Shared by the catch-all dispatcher and the OpenAPI inventory
 */

// Fail-closed mapping of namespaces/methods to core SveltyCMS permission IDs.
// Shared canonical resolvers keep `mapping(method)` polymorphic instead of
// ~42 distinct megamorphic closure identities, and a null-prototype object
// prevents prototype-chain keys (`toString`, `constructor`) from resolving.
const isReadMethod = (m: string) => m === "GET" || m === "HEAD";

const SYSTEM_RW = (m: string) => (isReadMethod(m) ? "system:read" : "system:settings");
const COLLECTIONS_RW = (m: string) => (isReadMethod(m) ? "collections:read" : "collections:write");
const COLLECTION_RW = (m: string) => (isReadMethod(m) ? "collection:read" : "collection:write");
const CONFIG_RW = (m: string) => (isReadMethod(m) ? "config:read" : "config:write");
const MEDIA_RWD = (m: string) => {
  if (m === "OPTIONS" || m === "GET") return "media:read";
  if (m === "DELETE") return "media:delete";
  return "media:write";
};
const MEDIA_VFS_RWD = (m: string) =>
  m === "DELETE" ? "media:delete" : isReadMethod(m) ? "media:read" : "media:write";
const WORKFLOW_RW = (m: string) => (isReadMethod(m) ? "collections:read" : "workflow:transition");
const CONTENT_EXPORT_RW = (m: string) => (isReadMethod(m) ? "content:read" : "content:export");
const CONTENT_IMPORT_RW = (m: string) => (isReadMethod(m) ? "content:read" : "content:import");
const CONTENT_SYNC_RW = (m: string) => (isReadMethod(m) ? "content:read" : "content:sync");
const MIGRATION_RW = (m: string) => (isReadMethod(m) ? "migration:read" : "migration:apply");
const BACKUP_RW = (m: string) => (isReadMethod(m) ? "backup:read" : "backup:create");
const USER_RW = (m: string) => (isReadMethod(m) ? "user:read" : "user:write");

export const ENDPOINT_PERMISSIONS: Record<string, string | ((method: string) => string)> =
  Object.assign(Object.create(null) as Record<string, string | ((method: string) => string)>, {
    collections: COLLECTIONS_RW,
    // Explicit drafts mapping: `/api/collections/:id/drafts…` resolves through
    // `collections`, and a future top-level `/api/drafts` namespace inherits the
    // same fail-closed collection read/write capability instead of being unmapped.
    drafts: COLLECTIONS_RW,
    "virtual-collections": COLLECTION_RW,
    content: COLLECTION_RW,
    "content-structure": COLLECTION_RW,
    search: "collection:read",
    events: "collection:read",
    graphql: COLLECTION_RW,
    media: MEDIA_RWD,
    widgets: SYSTEM_RW,
    system: SYSTEM_RW,
    settings: SYSTEM_RW,
    "system-settings": SYSTEM_RW,
    importer: "config:importexport",
    "import-data": "config:importexport",
    import: "config:importexport",
    export: "config:importexport",
    ai: "ai:use",
    "ai-builder": "system:settings",
    automations: "config:automations",
    // Reading the review panel needs only content read; advancing a step needs the
    // workflow capability. Definition CRUD is admin-gated inside the handler.
    workflows: WORKFLOW_RW,
    theme: SYSTEM_RW,
    // Personal dashboard layouts are written by editors/reviewers too. The
    // namespace gate therefore uses the dashboard capability (either
    // `dashboard:read` or the seeded `system:dashboard`), and the handler keeps
    // `scope=system` admin-only. Mapping it to `systemPreferences:*` blocked
    // every non-admin from reading/writing their own layout.
    "system-preferences": "dashboard:read",
    token: SYSTEM_RW,
    "website-tokens": SYSTEM_RW,
    webhooks: "config:webhooks",
    "system-webhooks": "config:webhooks",
    // Virtual folders are part of the media system (sidebar tree, folder CRUD,
    // drag-drop targets) — gate them with the media capabilities the media
    // endpoints use, not the admin-only `system:settings` capability.
    "system-virtual-folder": MEDIA_VFS_RWD,
    systemVirtualFolder: MEDIA_VFS_RWD,
    version: SYSTEM_RW,
    "version-check": SYSTEM_RW,
    permission: "system:admin",
    "system-jobs": SYSTEM_RW,
    dashboard: "dashboard:read",
    "openapi.json": SYSTEM_RW,
    database: SYSTEM_RW,
    logs: "system:admin",
    "api-keys": SYSTEM_RW,
    "remote-video": "collection:read",
    remoteVideo: "collection:read",

    // Data Operations permissions
    config: CONFIG_RW,
    "content-export": CONTENT_EXPORT_RW,
    "content-import": CONTENT_IMPORT_RW,
    migrations: MIGRATION_RW,
    importers: CONTENT_IMPORT_RW,
    backups: BACKUP_RW,
    "content-sync": CONTENT_SYNC_RW,
    config_sync: CONFIG_RW,
    "config-sync": CONFIG_RW,

    // Plugin Settings (encrypted per-tenant settings, gated behind plugin:settings:manage)
    "plugin-settings": "plugin:settings:manage",

    // GDPR — authenticated self-service (handler enforces self-or-admin)
    gdpr: USER_RW,
    commerce: COLLECTIONS_RW,
    stripe: COLLECTIONS_RW,
    seo: "collection:read",
    chat: "ai:use",
    forms: COLLECTIONS_RW,

    // Utility / ops namespaces previously fail-closed to isAdmin() only because
    // they were missing from this map. Explicit mappings keep fail-closed for
    // unknown keys while letting the matching capability through.
    marketplace: SYSTEM_RW,
    "send-mail": "system:settings",
    // `/api/testing` is admin-only at the dispatcher. The E2E/integration harness
    // reaches it through `__testBypass` (x-test-secret), which skips this map; a
    // normal authenticated non-admin must not pass the namespace root gate.
    testing: "system:admin",
    trash: "system:admin",
    debug: "system:admin",
    cache: "system:admin",
    metrics: SYSTEM_RW,
    telemetry: SYSTEM_RW,
    security: "system:admin",
  });
