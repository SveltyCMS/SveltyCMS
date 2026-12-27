/**
 * @file src/routes/api/[...path]/route-table.ts
 * @description Single declarative source of truth for catch-all API namespaces:
 * dispatcher handler binding, fail-closed endpoint permissions, and multi-tenant
 * request boundary enforcement.
 *
 * ### Features:
 * - Unified `API_ROUTE_TABLE` mapping every canonical namespace and its aliases
 * - Pure, zero-dependency module safe to import from hooks, scripts, and tests
 * - Shared canonical permission resolvers (polymorphic, zero megamorphic closures)
 * - Derived builders for `NAMESPACE_CONFIG`, `ENDPOINT_PERMISSIONS`, `TENANT_REQUIRED_NAMESPACES`,
 *   and cacheable API namespaces / prefixes
 */

export type EndpointPermission = string | ((method: string) => string);

export interface ApiRouteEntry {
  /** Handler module key in `+server.ts` (`LOADED_HANDLERS` / `DYNAMIC_HANDLERS`). Omit for permission-only namespaces. */
  readonly handler?: string;
  /** Exported handler function name in the handler module. */
  readonly fn?: string;
  /** Fail-closed capability required by `checkEndpointPermission`. Omit for public/setup/self-gated namespaces (unmapped => 403). */
  readonly permission?: EndpointPermission;
  /** True when the namespace only operates on tenant-owned rows and must fail closed without a tenant in MULTI_TENANT mode. */
  readonly tenantScoped: boolean;
  /** True when GET/HEAD requests on this namespace qualify for the `HYPER_TURBO` cacheable API lane. */
  readonly cacheable?: boolean;
  /** True when non-stashed GET 200 responses in `+server.ts` warm the L1 dispatcher turbo cache. */
  readonly dispatcherCacheable?: boolean;
  /** Additional namespace keys that share the exact same handler, permission, tenant scoping, and cacheability. */
  readonly aliases?: readonly string[];
}

// Shared canonical resolvers keep `mapping(method)` polymorphic instead of
// ~42 distinct megamorphic closure identities.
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

/**
 * Single declarative registry for all catch-all `/api/<namespace>` routes.
 *
 * Adding a new namespace here automatically wires:
 * - `+server.ts` (`NAMESPACE_CONFIG` / `NAMESPACE_MAP` / `_API_NAMESPACE_KEYS` / `CACHEABLE_GET_NAMESPACES`)
 * - `endpoint-permissions.ts` (`ENDPOINT_PERMISSIONS`, fail-closed null-prototype map)
 * - `tenant-required.server.ts` (`TENANT_REQUIRED_NAMESPACES`)
 * - `handle-request-classifier.ts` (`CACHEABLE_PREFIXES` / `CACHEABLE_SEGMENTS_SET`)
 */
export const API_ROUTE_TABLE: Readonly<Record<string, ApiRouteEntry>> = {
  // ── Auth, Users & Permissions ──────────────────────────────────────────────
  auth: { handler: "auth", fn: "handleAuthUserRoutes", tenantScoped: false },
  user: { handler: "auth", fn: "handleAuthUserRoutes", tenantScoped: false, cacheable: true },
  permission: {
    handler: "auth",
    fn: "handlePermissionRoutes",
    permission: "system:admin",
    tenantScoped: false,
    cacheable: true,
  },
  "get-tokens-provided": { handler: "auth", fn: "handleAuthUserRoutes", tenantScoped: false },
  // GDPR Right to Access / Erasure (authenticated self-service; handler enforces self-or-admin)
  gdpr: {
    handler: "auth-users",
    fn: "handleGdprRoutes",
    permission: USER_RW,
    tenantScoped: false,
  },
  scim: { handler: "scim", fn: "handleScimRoutes", tenantScoped: false },
  token: {
    handler: "tokens",
    fn: "handleTokenRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
    cacheable: true,
    aliases: ["website-tokens"],
  },
  "api-keys": {
    handler: "tokens",
    fn: "handleApiKeyRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
    cacheable: true,
  },

  // ── Collections & Content ──────────────────────────────────────────────────
  collections: {
    handler: "collections",
    fn: "handleCollectionsRoutes",
    permission: COLLECTIONS_RW,
    tenantScoped: true,
    cacheable: true,
    dispatcherCacheable: true,
  },

  "virtual-collections": {
    handler: "virtual-collections",
    fn: "handleVirtualCollectionsRoutes",
    permission: COLLECTION_RW,
    tenantScoped: true,
  },
  content: {
    handler: "content",
    fn: "handleContentRoutes",
    permission: COLLECTION_RW,
    tenantScoped: true,
    cacheable: true,
    dispatcherCacheable: true,
    aliases: ["content-structure"],
  },
  search: {
    handler: "content",
    fn: "handleContentRoutes",
    permission: "collection:read",
    tenantScoped: true,
  },
  events: {
    handler: "content",
    fn: "handleContentRoutes",
    permission: "collection:read",
    tenantScoped: true,
  },
  graphql: {
    handler: "content",
    fn: "handleGraphqlRoutes",
    permission: COLLECTION_RW,
    tenantScoped: false,
    cacheable: true,
  },

  // ── Media & Virtual Folders ────────────────────────────────────────────────
  media: {
    handler: "media",
    fn: "handleMediaRoutes",
    permission: MEDIA_RWD,
    tenantScoped: false,
    cacheable: true,
  },
  // Virtual folders are part of the media system (sidebar tree, folder CRUD,
  // drag-drop targets) — gate them with the media capabilities the media
  // endpoints use, not the admin-only `system:settings` capability.
  "system-virtual-folder": {
    handler: "system",
    fn: "handleSystemVirtualFolderRoutes",
    permission: MEDIA_VFS_RWD,
    tenantScoped: false,
  },

  // ── Dashboard & Preferences ────────────────────────────────────────────────
  dashboard: {
    handler: "dashboard",
    fn: "handleDashboardRoutes",
    permission: "dashboard:read",
    tenantScoped: true,
    cacheable: true,
  },
  // Personal dashboard layouts are written by editors/reviewers too. The
  // namespace gate therefore uses the dashboard capability (either
  // `dashboard:read` or the seeded `system:dashboard`), and the handler keeps
  // `scope=system` admin-only.
  "system-preferences": {
    handler: "system",
    fn: "handlePreferenceRoutes",
    permission: "dashboard:read",
    tenantScoped: false,
  },

  // ── System, Settings, AI & Workflows ───────────────────────────────────────
  widgets: {
    handler: "system",
    fn: "handleSystemRoutes",
    permission: SYSTEM_RW,
    tenantScoped: true,
    cacheable: true,
  },
  system: {
    handler: "system",
    fn: "handleSystemRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
    cacheable: true,
    dispatcherCacheable: true,
  },
  settings: {
    handler: "system",
    fn: "handleSettingsRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
    cacheable: true,
    dispatcherCacheable: true,
    aliases: ["system-settings"],
  },
  ai: {
    handler: "system",
    fn: "handleAiRoutes",
    permission: "ai:use",
    tenantScoped: false,
  },
  "ai-builder": {
    handler: "system",
    fn: "handleAiBuilderRoutes",
    permission: "system:settings",
    tenantScoped: false,
  },
  automations: {
    handler: "system",
    fn: "handleAutomationRoutes",
    permission: "config:automations",
    tenantScoped: false,
  },
  // Reading the review panel needs only content read; advancing a step needs the
  // workflow capability. Definition CRUD is admin-gated inside the handler.
  workflows: {
    handler: "system",
    fn: "handleWorkflowRoutes",
    permission: WORKFLOW_RW,
    tenantScoped: false,
    cacheable: true,
  },
  setup: { handler: "setup", fn: "handleSetupRoutes", tenantScoped: false },
  export: {
    handler: "system",
    fn: "handleExportRoutes",
    permission: "config:importexport",
    tenantScoped: false,
  },
  import: {
    handler: "system",
    fn: "handleImportRoutes",
    permission: "config:importexport",
    tenantScoped: false,
  },
  metrics: {
    handler: "system",
    fn: "handleSystemRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  telemetry: {
    handler: "system",
    fn: "handleSystemRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  security: {
    handler: "system",
    fn: "handleSystemRoutes",
    permission: "system:admin",
    tenantScoped: false,
  },
  theme: {
    handler: "system",
    fn: "handleThemeRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  health: { handler: "system", fn: "handleHealthRoutes", tenantScoped: false },
  database: {
    handler: "system",
    fn: "handleDatabaseRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  logs: {
    handler: "system",
    fn: "handleLogsRoutes",
    permission: "system:admin",
    tenantScoped: false,
  },
  webhooks: {
    handler: "system",
    fn: "handleWebhookRoutes",
    permission: "config:webhooks",
    tenantScoped: true,
  },
  version: {
    handler: "system",
    fn: "handleVersionRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  "system-jobs": {
    handler: "system",
    fn: "handleSystemJobRoutes",
    permission: SYSTEM_RW,
    tenantScoped: true,
  },
  // Plugin Settings (encrypted per-tenant settings, gated behind plugin:settings:manage)
  "plugin-settings": {
    handler: "system",
    fn: "handlePluginSettingsRoutes",
    permission: "plugin:settings:manage",
    tenantScoped: true,
  },

  // ── Data Operations & Transfer ─────────────────────────────────────────────
  config: {
    handler: "config",
    fn: "handleConfigRoutes",
    permission: CONFIG_RW,
    tenantScoped: false,
    cacheable: true,
    dispatcherCacheable: true,
    aliases: ["config_sync", "config-sync"],
  },
  "content-export": {
    handler: "content-transfer",
    fn: "handleContentExportRoutes",
    permission: CONTENT_EXPORT_RW,
    tenantScoped: true,
  },
  "content-import": {
    handler: "content-transfer",
    fn: "handleContentImportRoutes",
    permission: CONTENT_IMPORT_RW,
    tenantScoped: true,
  },
  importer: {
    handler: "content-transfer",
    fn: "handleImporterRoutes",
    permission: "config:importexport",
    tenantScoped: true,
  },
  importers: {
    handler: "content-transfer",
    fn: "handleImporterRoutes",
    permission: CONTENT_IMPORT_RW,
    tenantScoped: true,
  },
  migrations: {
    handler: "migrations",
    fn: "handleMigrationRoutes",
    permission: MIGRATION_RW,
    tenantScoped: false,
  },
  backups: {
    handler: "backups",
    fn: "handleBackupRoutes",
    permission: BACKUP_RW,
    tenantScoped: false,
  },
  "content-sync": {
    handler: "content-sync",
    fn: "handleContentSyncRoutes",
    permission: CONTENT_SYNC_RW,
    tenantScoped: true,
  },

  // ── Commerce & Forms ───────────────────────────────────────────────────────
  commerce: {
    handler: "commerce",
    fn: "handleCommerceRoutes",
    permission: COLLECTIONS_RW,
    tenantScoped: false,
  },
  stripe: {
    handler: "commerce",
    fn: "handleStripeRoutes",
    permission: COLLECTIONS_RW,
    tenantScoped: false,
  },
  forms: {
    handler: "forms",
    fn: "handleFormsRoutes",
    permission: COLLECTIONS_RW,
    tenantScoped: false,
  },

  // ── Utility & Ops ──────────────────────────────────────────────────────────
  cache: {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: "system:admin",
    tenantScoped: false,
  },
  marketplace: {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  "version-check": {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  "send-mail": {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: "system:settings",
    tenantScoped: false,
  },
  trash: {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: "system:admin",
    tenantScoped: true,
  },
  "remote-video": {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: "collection:read",
    tenantScoped: false,
  },
  debug: {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: "system:admin",
    tenantScoped: false,
  },
  "openapi.json": {
    handler: "utility",
    fn: "handleUtilityRoutes",
    permission: SYSTEM_RW,
    tenantScoped: false,
  },
  seo: {
    handler: "utility",
    fn: "handleUtilityRoutes",
    // Link suggestions is a POST that only reads content; the seeded editor
    // roles carry `collections:read` (plural), not the legacy singular id.
    permission: "collections:read",
    tenantScoped: false,
  },

  // ── Testing Harness (fail-closed in production) ────────────────────────────
  // `/api/testing` is admin-only at the dispatcher. The E2E/integration harness
  // reaches it through `__testBypass` (x-test-secret), which skips this map; a
  // normal authenticated non-admin must not pass the namespace root gate.
  testing: {
    handler: "testing",
    fn: "handleTestingRoutes",
    permission: "system:admin",
    tenantScoped: false,
  },
  reset: { handler: "testing", fn: "handleTestingRoutes", tenantScoped: false },
  seed: { handler: "testing", fn: "handleTestingRoutes", tenantScoped: false },
  reinitialize: { handler: "testing", fn: "handleTestingRoutes", tenantScoped: false },
};

/** Derive the flat namespace -> `{ handler, fn }` dispatch table from `API_ROUTE_TABLE`. */
export function buildNamespaceConfig(
  table: Readonly<Record<string, ApiRouteEntry>> = API_ROUTE_TABLE,
): Record<string, { handler: string; fn: string }> {
  const result: Record<string, { handler: string; fn: string }> = {};
  for (const [namespace, entry] of Object.entries(table)) {
    if (!entry.handler || !entry.fn) continue;
    const binding = { handler: entry.handler, fn: entry.fn };
    result[namespace] = binding;
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        result[alias] = binding;
      }
    }
  }
  return result;
}

/** Derive the null-prototype fail-closed `ENDPOINT_PERMISSIONS` map from `API_ROUTE_TABLE`. */
export function buildEndpointPermissions(
  table: Readonly<Record<string, ApiRouteEntry>> = API_ROUTE_TABLE,
): Record<string, EndpointPermission> {
  const map: Record<string, EndpointPermission> = Object.create(null);
  for (const [namespace, entry] of Object.entries(table)) {
    if (entry.permission === undefined) continue;
    map[namespace] = entry.permission;
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        map[alias] = entry.permission;
      }
    }
  }
  return map;
}

/** Derive the set of tenant-required API namespaces from `API_ROUTE_TABLE`. */
export function buildTenantRequiredNamespaces(
  table: Readonly<Record<string, ApiRouteEntry>> = API_ROUTE_TABLE,
): ReadonlySet<string> {
  const namespaces = new Set<string>();
  for (const [namespace, entry] of Object.entries(table)) {
    if (!entry.tenantScoped) continue;
    namespaces.add(namespace);
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        namespaces.add(alias);
      }
    }
  }
  return namespaces;
}

/** Derive the set of dispatcher-cacheable API namespaces (and aliases) from `API_ROUTE_TABLE`. */
export function buildCacheableNamespaces(
  table: Readonly<Record<string, ApiRouteEntry>> = API_ROUTE_TABLE,
): ReadonlySet<string> {
  const namespaces = new Set<string>();
  for (const [namespace, entry] of Object.entries(table)) {
    if (!entry.dispatcherCacheable) continue;
    namespaces.add(namespace);
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        namespaces.add(alias);
      }
    }
  }
  return namespaces;
}

/** Derive `/api/<namespace>` prefixes (and aliases) for all cacheable routes in `API_ROUTE_TABLE`. */
export function buildCacheablePrefixes(
  table: Readonly<Record<string, ApiRouteEntry>> = API_ROUTE_TABLE,
): readonly string[] {
  const prefixes: string[] = [];
  for (const [namespace, entry] of Object.entries(table)) {
    if (!entry.cacheable) continue;
    prefixes.push(`/api/${namespace}`);
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        prefixes.push(`/api/${alias}`);
      }
    }
  }
  return prefixes;
}
