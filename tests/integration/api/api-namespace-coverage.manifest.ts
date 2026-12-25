/**
 * @file tests/integration/api/api-namespace-coverage.manifest.ts
 * @description Shared HTTP coverage manifest for every canonical key and alias in
 * `API_ROUTE_TABLE`. Every entry pins exact status codes and handler-specific
 * envelopes so a route-table namespace cannot silently lose its HTTP contract.
 *
 * ### Features:
 * - One entry per canonical namespace and per alias (handler binding pinned)
 * - Exact unauth denial + admin reachability probes for all 69 keys
 * - Authorization negatives for privileged/dangerous namespaces
 * - Non-destructive probes only (the single system-preferences write is cleaned up)
 */

import { expect } from "vitest";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export type ProbeAuth = "none" | "admin" | "admin-test-secret" | "editor" | "test-secret";

export interface ProbeResult {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
  text: string;
  contentType: string;
}

export interface ProbeExpectation {
  status: number;
  /** Asserts `body.success === success`. */
  success?: boolean;
  /** Asserts the standard AppError envelope code (`body.code`). */
  code?: string;
  /** Asserts the standard AppError envelope message (`body.message`). */
  message?: string | RegExp;
  /** Asserts `body.error.code` (legacy `errorResponse` helper envelope). */
  nestedErrorCode?: string;
  /** Asserts each key is an own property of the top-level body. */
  hasKeys?: readonly string[];
  /** Asserts each key is an own property of the object `body.data`. */
  dataKeys?: readonly string[];
  dataIsArray?: boolean;
  dataIsObject?: boolean;
  textIncludes?: readonly string[];
  contentTypeIncludes?: string;
  /** SSE/stream responses are cancelled instead of buffered. */
  streaming?: boolean;
  check?: (result: ProbeResult) => void;
}

export interface HttpProbe {
  name: string;
  method: HttpMethod;
  path: string;
  auth: ProbeAuth;
  body?: unknown;
  headers?: Record<string, string>;
  expect: ProbeExpectation;
}

export interface NamespaceCoverage {
  /** Dispatcher binding from `buildNamespaceConfig(API_ROUTE_TABLE)`; null for permission-only keys. */
  dispatch: { handler: string; fn: string } | null;
  dangerous?: boolean;
  note?: string;
  probes: readonly HttpProbe[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const UNAUTH: ProbeExpectation = {
  status: 401,
  success: false,
  code: "UNAUTHORIZED",
  message: "Authentication required",
};

const EDITOR_INSUFFICIENT: ProbeExpectation = {
  status: 403,
  success: false,
  code: "FORBIDDEN",
  message: "Forbidden: Insufficient permissions",
};

const editorRoleDenied = (namespace: string): ProbeExpectation => ({
  status: 403,
  success: false,
  code: "FORBIDDEN",
  message: `Forbidden: Role editor denied for ${namespace}`,
});

const TESTING_SECRET_MISSING: ProbeExpectation = {
  status: 401,
  success: false,
  code: "TESTING_SECRET_MISSING",
  message: "Unauthorized: Testing endpoints are disabled",
};

const SETUP_ALREADY_COMPLETE: ProbeExpectation = {
  status: 403,
  code: "SETUP_ALREADY_COMPLETE",
  check: (result) => {
    // The turbo pipeline's error exit serializes `{ error, code }` (no success flag).
    expect(result.body.error, "setup error field").toBe("Setup already complete");
  },
};

function unauth(
  method: HttpMethod,
  path: string,
  expectSpec: ProbeExpectation = UNAUTH,
  body?: unknown,
): HttpProbe {
  return {
    name: `unauth ${method} ${path}`,
    method,
    path,
    auth: "none",
    ...(body !== undefined ? { body } : {}),
    expect: expectSpec,
  };
}

function admin(
  method: HttpMethod,
  path: string,
  expectSpec: ProbeExpectation,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): HttpProbe {
  return {
    name: `admin ${method} ${path}`,
    method,
    path,
    auth: "admin",
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    expect: expectSpec,
  };
}

function adminTestSecret(
  method: HttpMethod,
  path: string,
  expectSpec: ProbeExpectation,
): HttpProbe {
  return {
    name: `admin+test-secret ${method} ${path}`,
    method,
    path,
    auth: "admin-test-secret",
    expect: expectSpec,
  };
}

function editor(
  method: HttpMethod,
  path: string,
  expectSpec: ProbeExpectation,
  options: { body?: unknown } = {},
): HttpProbe {
  return {
    name: `editor ${method} ${path}`,
    method,
    path,
    auth: "editor",
    ...(options.body !== undefined ? { body: options.body } : {}),
    expect: expectSpec,
  };
}

function testSecret(
  method: HttpMethod,
  path: string,
  body: unknown,
  expectSpec: ProbeExpectation,
): HttpProbe {
  return {
    name: `test-secret ${method} ${path}`,
    method,
    path,
    auth: "test-secret",
    body,
    expect: expectSpec,
  };
}

const PREFERENCE_KEY = "__api_namespace_coverage_probe__";

export const API_NAMESPACE_COVERAGE: Readonly<Record<string, NamespaceCoverage>> = {
  // ── Auth, Users & Permissions ─────────────────────────────────────────────
  auth: {
    dispatch: { handler: "auth", fn: "handleAuthUserRoutes" },
    probes: [
      unauth("GET", "/api/auth"),
      admin("GET", "/api/auth", {
        status: 200,
        success: true,
        dataIsObject: true,
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && typeof data.email === "string", "auth email").toBe(true);
        },
      }),
      editor("GET", "/api/auth", { status: 200, success: true, dataIsObject: true }),
    ],
  },
  user: {
    dispatch: { handler: "auth", fn: "handleAuthUserRoutes" },
    probes: [
      unauth("GET", "/api/user"),
      admin("GET", "/api/user", {
        status: 200,
        success: true,
        dataIsArray: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/user", EDITOR_INSUFFICIENT),
    ],
  },
  permission: {
    dispatch: { handler: "auth", fn: "handlePermissionRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/permission/list"),
      admin("GET", "/api/permission/list", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/permission/list", editorRoleDenied("permission")),
    ],
  },
  "get-tokens-provided": {
    dispatch: { handler: "auth", fn: "handleAuthUserRoutes" },
    probes: [
      unauth("GET", "/api/get-tokens-provided"),
      admin("GET", "/api/get-tokens-provided", {
        status: 200,
        hasKeys: ["google", "twitch", "tiktok"],
        check: (result) => {
          expect(typeof result.body.google, "google flag").toBe("boolean");
          expect(typeof result.body.twitch, "twitch flag").toBe("boolean");
          expect(typeof result.body.tiktok, "tiktok flag").toBe("boolean");
        },
      }),
      editor("GET", "/api/get-tokens-provided", editorRoleDenied("get-tokens-provided")),
    ],
  },
  gdpr: {
    dispatch: { handler: "auth-users", fn: "handleGdprRoutes" },
    probes: [
      unauth("GET", "/api/gdpr"),
      admin("GET", "/api/gdpr", {
        status: 405,
        success: false,
        code: "METHOD_NOT_ALLOWED",
        message: "Method not allowed",
      }),
      admin(
        "POST",
        "/api/gdpr",
        {
          status: 400,
          success: false,
          code: "INVALID_USER_ID",
          message: "userId is required",
        },
        { body: {} },
      ),
      editor(
        "POST",
        "/api/gdpr",
        {
          status: 403,
          success: false,
          code: "FORBIDDEN",
          message: "Forbidden: can only manage your own data",
        },
        {
          body: { action: "export", userId: "someone-else" },
        },
      ),
    ],
  },
  scim: {
    dispatch: { handler: "scim", fn: "handleScimRoutes" },
    dangerous: true,
    note: "SCIM is admin-only at the endpoint gate; an admin session satisfies validateScimAuth while a real SCIM bearer token is required for integrations.",
    probes: [
      unauth("GET", "/api/scim/v2/Users"),
      admin("GET", "/api/scim/v2/Users", {
        status: 200,
        hasKeys: ["schemas", "totalResults", "Resources"],
        check: (result) => {
          const schemas = result.body.schemas;
          expect(Array.isArray(schemas), "SCIM schemas array").toBe(true);
          expect(
            Array.isArray(schemas) &&
              schemas.includes("urn:ietf:params:scim:api:messages:2.0:ListResponse"),
            "SCIM ListResponse schema",
          ).toBe(true);
          expect(Array.isArray(result.body.Resources), "SCIM Resources array").toBe(true);
        },
      }),
      admin("GET", "/api/scim/v2/ServiceProviderConfig", {
        status: 200,
        hasKeys: ["schemas", "patch", "bulk", "filter", "authenticationSchemes"],
      }),
      editor("GET", "/api/scim/v2/Users", editorRoleDenied("scim")),
    ],
  },
  token: {
    dispatch: { handler: "tokens", fn: "handleTokenRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/token/list"),
      unauth("GET", "/api/token/validate-token/__probe_missing__", {
        status: 404,
        success: false,
        code: "NOT_FOUND",
        message: "Token not found or invalid",
      }),
      admin("GET", "/api/token/list", {
        status: 200,
        success: true,
        dataIsArray: true,
        hasKeys: ["success", "data", "pagination"],
      }),
      editor("GET", "/api/token/list", editorRoleDenied("token")),
    ],
  },
  "website-tokens": {
    dispatch: { handler: "tokens", fn: "handleTokenRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/website-tokens"),
      admin("GET", "/api/website-tokens", {
        status: 200,
        success: true,
        dataIsArray: true,
        hasKeys: ["success", "data", "pagination"],
      }),
      editor("GET", "/api/website-tokens", editorRoleDenied("website-tokens")),
    ],
  },
  "api-keys": {
    dispatch: { handler: "tokens", fn: "handleApiKeyRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/api-keys"),
      admin("GET", "/api/api-keys", {
        status: 200,
        success: true,
        dataIsArray: true,
        hasKeys: ["success", "data", "pagination"],
      }),
      editor("GET", "/api/api-keys", editorRoleDenied("api-keys")),
    ],
  },

  // ── Collections & Content ─────────────────────────────────────────────────
  collections: {
    dispatch: { handler: "collections", fn: "handleCollectionsRoutes" },
    probes: [
      unauth("GET", "/api/collections"),
      admin("GET", "/api/collections", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/collections", { status: 200, success: true }),
    ],
  },
  "virtual-collections": {
    dispatch: { handler: "virtual-collections", fn: "handleVirtualCollectionsRoutes" },
    dangerous: true,
    note: "Unified Data Hub is disabled in the default harness; the handler fails closed with 503 PLUGIN_NOT_ENABLED.",
    probes: [
      unauth("GET", "/api/virtual-collections"),
      admin("GET", "/api/virtual-collections", {
        status: 503,
        success: false,
        code: "PLUGIN_NOT_ENABLED",
        // Production scrubs 5xx messages; the code still proves the handler gate ran.
        message: "An internal server error occurred.",
      }),
      editor("GET", "/api/virtual-collections", editorRoleDenied("virtual-collections")),
    ],
  },
  content: {
    dispatch: { handler: "content", fn: "handleContentRoutes" },
    probes: [
      unauth("GET", "/api/content"),
      admin("GET", "/api/content/version", {
        status: 200,
        success: true,
        dataKeys: ["version"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && typeof data.version === "number", "content version").toBe(true);
        },
      }),
    ],
  },
  "content-structure": {
    dispatch: { handler: "content", fn: "handleContentRoutes" },
    probes: [
      unauth("GET", "/api/content-structure"),
      admin("GET", "/api/content-structure", {
        status: 200,
        success: true,
        dataKeys: ["contentNodes", "version"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.contentNodes), "contentNodes array").toBe(
            true,
          );
        },
      }),
    ],
  },
  search: {
    dispatch: { handler: "content", fn: "handleContentRoutes" },
    probes: [
      unauth("GET", "/api/search?q=__probe__"),
      admin("GET", "/api/search?q=__probe__&limit=1", {
        status: 200,
        hasKeys: ["items", "total", "page", "pageSize", "totalPages"],
        check: (result) => {
          expect(Array.isArray(result.body.items), "search items array").toBe(true);
          expect(typeof result.body.total, "search total").toBe("number");
        },
      }),
    ],
  },
  events: {
    dispatch: { handler: "content", fn: "handleContentRoutes" },
    probes: [
      unauth("GET", "/api/events"),
      admin("GET", "/api/events", {
        status: 200,
        streaming: true,
        contentTypeIncludes: "text/event-stream",
      }),
    ],
  },
  graphql: {
    dispatch: { handler: "content", fn: "handleGraphqlRoutes" },
    probes: [
      unauth("GET", "/api/graphql"),
      admin(
        "POST",
        "/api/graphql",
        {
          status: 200,
          check: (result) => {
            const data = result.body.data;
            expect(isRecord(data) && data.__typename === "Query", "graphql __typename").toBe(true);
          },
        },
        { body: { query: "{ __typename }" } },
      ),
    ],
  },

  // ── Media & Virtual Folders ───────────────────────────────────────────────
  media: {
    dispatch: { handler: "media", fn: "handleMediaRoutes" },
    probes: [
      unauth("GET", "/api/media/list"),
      admin("GET", "/api/media/list", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/media/list", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
    ],
  },
  "system-virtual-folder": {
    dispatch: { handler: "system", fn: "handleSystemVirtualFolderRoutes" },
    probes: [
      unauth("GET", "/api/system-virtual-folder"),
      admin("GET", "/api/system-virtual-folder", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/system-virtual-folder", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
    ],
  },

  // ── Dashboard & Preferences ───────────────────────────────────────────────
  dashboard: {
    dispatch: { handler: "dashboard", fn: "handleDashboardRoutes" },
    probes: [
      unauth("GET", "/api/dashboard/stats"),
      admin("GET", "/api/dashboard/stats", {
        status: 200,
        hasKeys: ["contentCount", "userCount", "mediaCount", "storageUsed", "healthStatus"],
        check: (result) => {
          expect(typeof result.body.contentCount, "dashboard contentCount").toBe("number");
          expect(result.body.healthStatus, "dashboard healthStatus").toBe("healthy");
        },
      }),
      editor("GET", "/api/dashboard/stats", {
        status: 200,
        hasKeys: ["contentCount", "userCount", "mediaCount", "storageUsed", "healthStatus"],
      }),
    ],
  },
  "system-preferences": {
    dispatch: { handler: "system", fn: "handlePreferenceRoutes" },
    probes: [
      unauth("GET", `/api/system-preferences?key=${PREFERENCE_KEY}`),
      admin("GET", "/api/system-preferences?key=__api_namespace_missing_pref__", {
        status: 404,
        success: false,
        message: "Preference not found",
      }),
      admin(
        "POST",
        "/api/system-preferences",
        { status: 200, success: true },
        {
          body: { key: PREFERENCE_KEY, value: { probe: true } },
        },
      ),
      admin("GET", `/api/system-preferences?key=${PREFERENCE_KEY}`, {
        status: 200,
        check: (result) => {
          expect(result.body, "preference round-trip").toEqual({ probe: true });
        },
      }),
      admin("DELETE", `/api/system-preferences?key=${PREFERENCE_KEY}`, {
        status: 200,
        success: true,
      }),
      editor("GET", "/api/system-preferences?key=__api_namespace_missing_pref__", {
        status: 404,
        success: false,
        message: "Preference not found",
      }),
    ],
  },

  // ── System, Settings, AI & Workflows ──────────────────────────────────────
  widgets: {
    dispatch: { handler: "system", fn: "handleSystemRoutes" },
    probes: [
      unauth("GET", "/api/widgets/list"),
      admin("GET", "/api/widgets/list", {
        status: 200,
        success: true,
        dataKeys: ["widgets", "tenantId"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.widgets), "widgets array").toBe(true);
        },
      }),
      editor("GET", "/api/widgets/list", editorRoleDenied("widgets")),
    ],
  },
  system: {
    dispatch: { handler: "system", fn: "handleSystemRoutes" },
    probes: [
      // /api/system/health is an exact public route handled by the dispatcher fast path.
      unauth("GET", "/api/system/health", {
        status: 200,
        check: (result) => {
          expect(typeof result.body.ready, "health ready boolean").toBe("boolean");
          expect(typeof result.body.status, "health status string").toBe("string");
          expect(result.body.status, "health status").toBe("healthy");
          expect(result.body.ready, "health ready").toBe(true);
        },
      }),
      admin("GET", "/api/system/version", {
        status: 200,
        success: true,
        dataKeys: ["currentVersion"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && typeof data.currentVersion === "string", "version string").toBe(
            true,
          );
        },
      }),
    ],
  },
  settings: {
    dispatch: { handler: "system", fn: "handleSettingsRoutes" },
    probes: [
      unauth("GET", "/api/settings/site"),
      unauth("GET", "/api/settings/public", {
        status: 200,
        success: true,
        dataIsObject: true,
      }),
      admin("GET", "/api/settings/all", {
        status: 200,
        success: true,
        hasKeys: ["success", "values"],
        check: (result) => {
          expect(isRecord(result.body.values), "settings values object").toBe(true);
        },
      }),
      editor("GET", "/api/settings/site", editorRoleDenied("settings")),
    ],
  },
  "system-settings": {
    dispatch: { handler: "system", fn: "handleSettingsRoutes" },
    probes: [
      unauth("GET", "/api/system-settings"),
      admin("GET", "/api/system-settings", {
        status: 200,
        success: true,
        hasKeys: ["success", "values"],
      }),
      editor("GET", "/api/system-settings", editorRoleDenied("system-settings")),
    ],
  },
  ai: {
    dispatch: { handler: "system", fn: "handleAiRoutes" },
    probes: [
      unauth("GET", "/api/ai"),
      admin("GET", "/api/ai", {
        status: 404,
        success: false,
        message: "AI action undefined not found",
      }),
      editor("GET", "/api/ai", {
        status: 404,
        success: false,
        message: "AI action undefined not found",
      }),
    ],
  },
  "ai-builder": {
    dispatch: { handler: "system", fn: "handleAiBuilderRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/ai-builder"),
      admin("GET", "/api/ai-builder", {
        status: 405,
        success: false,
        code: "METHOD_NOT_ALLOWED",
        message: "Method GET not allowed for ai-builder",
      }),
      admin(
        "POST",
        "/api/ai-builder/__probe__",
        {
          status: 404,
          success: false,
          code: "NOT_FOUND",
          message: "Unknown AI builder action",
        },
        { body: {} },
      ),
      editor("GET", "/api/ai-builder", editorRoleDenied("ai-builder")),
    ],
  },
  automations: {
    dispatch: { handler: "system", fn: "handleAutomationRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/automations"),
      admin("GET", "/api/automations", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/automations", editorRoleDenied("automations")),
    ],
  },
  workflows: {
    dispatch: { handler: "system", fn: "handleWorkflowRoutes" },
    probes: [
      unauth("GET", "/api/workflows?collectionId=__probe__"),
      admin("GET", "/api/workflows?collectionId=__probe__", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/workflows?collectionId=__probe__", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
    ],
  },
  setup: {
    dispatch: { handler: "setup", fn: "handleSetupRoutes" },
    dangerous: true,
    note: "Post-install contract: handle-system-state rejects every /api/setup/* request with 403 SETUP_ALREADY_COMPLETE before the dispatcher runs.",
    probes: [
      unauth("GET", "/api/setup/status", SETUP_ALREADY_COMPLETE),
      admin("GET", "/api/setup/status", SETUP_ALREADY_COMPLETE),
      admin("POST", "/api/setup/complete", SETUP_ALREADY_COMPLETE, { body: {} }),
    ],
  },
  export: {
    dispatch: { handler: "system", fn: "handleExportRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/export"),
      admin(
        "POST",
        "/api/export",
        {
          status: 200,
          success: true,
          check: (result) => {
            const data = result.body.data;
            expect(isRecord(data) && data.success === true, "export data.success").toBe(true);
            expect(isRecord(data) && data.message === "Export started", "export message").toBe(
              true,
            );
          },
        },
        { body: { type: "__probe__" } },
      ),
      editor("POST", "/api/export", editorRoleDenied("export"), { body: { type: "__probe__" } }),
    ],
  },
  import: {
    dispatch: { handler: "system", fn: "handleImportRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/import", UNAUTH, {}),
      admin(
        "POST",
        "/api/import",
        {
          status: 200,
          success: true,
          check: (result) => {
            const data = result.body.data;
            expect(isRecord(data) && data.success === true, "import data.success").toBe(true);
          },
        },
        { body: {} },
      ),
      editor("POST", "/api/import", editorRoleDenied("import"), { body: {} }),
    ],
  },
  metrics: {
    dispatch: { handler: "system", fn: "handleSystemRoutes" },
    probes: [
      unauth("GET", "/api/metrics"),
      admin("GET", "/api/metrics", {
        status: 200,
        success: true,
        hasKeys: ["success", "data"],
      }),
      editor("GET", "/api/metrics", editorRoleDenied("metrics")),
    ],
  },
  telemetry: {
    dispatch: { handler: "system", fn: "handleSystemRoutes" },
    probes: [
      unauth("GET", "/api/telemetry/wasm"),
      admin("GET", "/api/telemetry/wasm", {
        status: 200,
        success: true,
        dataKeys: ["global", "pools"],
      }),
    ],
  },
  security: {
    dispatch: { handler: "system", fn: "handleSystemRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/security/stats"),
      admin("GET", "/api/security/stats", {
        status: 200,
        hasKeys: ["activeIncidents", "overallStatus", "metrics"],
        check: (result) => {
          expect(typeof result.body.activeIncidents, "activeIncidents").toBe("number");
        },
      }),
      editor("GET", "/api/security/stats", editorRoleDenied("security")),
    ],
  },
  theme: {
    dispatch: { handler: "system", fn: "handleThemeRoutes" },
    probes: [
      unauth("GET", "/api/theme/get-current-theme"),
      admin("GET", "/api/theme/get-current-theme", {
        status: 200,
        check: (result) => {
          expect(typeof result.body.name, "theme name").toBe("string");
        },
      }),
      editor("GET", "/api/theme/get-current-theme", {
        status: 200,
        check: (result) => {
          expect(typeof result.body.name, "theme name for editor").toBe("string");
        },
      }),
    ],
  },
  health: {
    dispatch: { handler: "system", fn: "handleHealthRoutes" },
    probes: [
      unauth("GET", "/api/health", {
        status: 200,
        success: true,
        hasKeys: ["success", "status", "overallStatus", "ready", "data"],
        check: (result) => {
          expect(result.body.status, "health status").toBe("healthy");
          expect(result.body.ready, "health ready").toBe(true);
        },
      }),
      admin("GET", "/api/health", {
        status: 200,
        success: true,
        hasKeys: ["success", "status", "overallStatus", "ready", "data"],
      }),
      adminTestSecret("GET", "/api/health", {
        status: 200,
        success: true,
        hasKeys: ["success", "status", "overallStatus", "ready", "data"],
        check: (result) => {
          expect(result.body.status, "health status").toBe("healthy");
          expect(result.body.ready, "health ready").toBe(true);
        },
      }),
    ],
  },
  database: {
    dispatch: { handler: "system", fn: "handleDatabaseRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/database/status"),
      admin("GET", "/api/database/status", {
        status: 200,
        success: true,
        dataKeys: ["health", "metrics", "database", "system"],
      }),
      editor("GET", "/api/database/status", editorRoleDenied("database")),
    ],
  },
  logs: {
    dispatch: { handler: "system", fn: "handleLogsRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/logs/audit"),
      admin("GET", "/api/logs/audit", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/logs/audit", editorRoleDenied("logs")),
    ],
  },
  webhooks: {
    dispatch: { handler: "system", fn: "handleWebhookRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/webhooks"),
      admin("GET", "/api/webhooks", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/webhooks", editorRoleDenied("webhooks")),
    ],
  },
  version: {
    dispatch: { handler: "system", fn: "handleVersionRoutes" },
    probes: [
      unauth("GET", "/api/version"),
      admin("GET", "/api/version", {
        status: 200,
        success: true,
        dataKeys: ["currentVersion"],
      }),
      editor("GET", "/api/version", editorRoleDenied("version")),
    ],
  },
  "system-jobs": {
    dispatch: { handler: "system", fn: "handleSystemJobRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/system-jobs"),
      admin("GET", "/api/system-jobs", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/system-jobs", editorRoleDenied("system-jobs")),
    ],
  },
  "plugin-settings": {
    dispatch: { handler: "system", fn: "handlePluginSettingsRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/plugin-settings/commerce"),
      admin("GET", "/api/plugin-settings/commerce", {
        status: 200,
        success: true,
        dataKeys: ["settings"],
      }),
      editor("GET", "/api/plugin-settings/commerce", editorRoleDenied("plugin-settings")),
    ],
  },

  // ── Data Operations & Transfer ────────────────────────────────────────────
  config: {
    dispatch: { handler: "config", fn: "handleConfigRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/config/resources"),
      admin("GET", "/api/config/resources", {
        status: 200,
        success: true,
        dataKeys: ["resources", "excluded"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.resources), "config resources array").toBe(
            true,
          );
        },
      }),
      editor("GET", "/api/config/resources", editorRoleDenied("config")),
    ],
  },
  config_sync: {
    dispatch: { handler: "config", fn: "handleConfigRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/config_sync"),
      admin("GET", "/api/config_sync", {
        status: 200,
        hasKeys: ["status", "changes", "unmetRequirements"],
        check: (result) => {
          expect(
            result.body.status === "in_sync" || result.body.status === "changes_detected",
            `config_sync status ${String(result.body.status)}`,
          ).toBe(true);
          expect(result.headers.get("deprecation"), "Deprecation header").toBe("true");
        },
      }),
      editor("GET", "/api/config_sync", editorRoleDenied("config_sync")),
    ],
  },
  "config-sync": {
    dispatch: { handler: "config", fn: "handleConfigRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/config-sync"),
      admin("GET", "/api/config-sync", {
        status: 200,
        hasKeys: ["status", "changes", "unmetRequirements"],
        check: (result) => {
          expect(
            result.body.status === "in_sync" || result.body.status === "changes_detected",
            `config-sync status ${String(result.body.status)}`,
          ).toBe(true);
          expect(result.headers.get("deprecation"), "Deprecation header").toBe("true");
        },
      }),
      editor("GET", "/api/config-sync", editorRoleDenied("config-sync")),
    ],
  },
  "content-export": {
    dispatch: { handler: "content-transfer", fn: "handleContentExportRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/content-export/jobs/__missing__"),
      admin("GET", "/api/content-export/jobs/__missing__", {
        status: 404,
        success: false,
        message: "Job not found: __missing__",
      }),
      editor("GET", "/api/content-export/jobs/__missing__", editorRoleDenied("content-export")),
    ],
  },
  "content-import": {
    dispatch: { handler: "content-transfer", fn: "handleContentImportRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/content-import/jobs/__missing__"),
      admin("GET", "/api/content-import/jobs/__missing__", {
        status: 404,
        success: false,
        message: "Job not found: __missing__",
      }),
      editor("GET", "/api/content-import/jobs/__missing__", editorRoleDenied("content-import")),
    ],
  },
  importer: {
    dispatch: { handler: "content-transfer", fn: "handleImporterRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/importer"),
      admin("GET", "/api/importer", {
        status: 404,
        success: false,
        message: 'Importer action "(none)" is not implemented',
      }),
      editor("GET", "/api/importer", editorRoleDenied("importer")),
    ],
  },
  importers: {
    dispatch: { handler: "content-transfer", fn: "handleImporterRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/importers/sources"),
      admin("GET", "/api/importers/sources", {
        status: 200,
        success: true,
        dataKeys: ["sources"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.sources), "importer sources array").toBe(
            true,
          );
          expect(isRecord(data) && (data.sources as unknown[]).length > 0, "importer sources").toBe(
            true,
          );
        },
      }),
      editor("GET", "/api/importers/sources", editorRoleDenied("importers")),
    ],
  },
  migrations: {
    dispatch: { handler: "migrations", fn: "handleMigrationRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/migrations/status"),
      admin("GET", "/api/migrations/status", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      admin(
        "POST",
        "/api/migrations/verify",
        {
          status: 400,
          success: false,
          message: "planId is required for verification (or migrationId from apply)",
        },
        { body: {} },
      ),
      editor("GET", "/api/migrations/status", editorRoleDenied("migrations")),
    ],
  },
  backups: {
    dispatch: { handler: "backups", fn: "handleBackupRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/backups"),
      admin("GET", "/api/backups", {
        status: 200,
        success: true,
        dataKeys: ["backups", "message"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.backups), "backups array").toBe(true);
        },
      }),
      admin(
        "POST",
        "/api/backups/validate",
        {
          status: 400,
          success: false,
          message: "backupPath is required",
          nestedErrorCode: "MISSING_PARAM",
        },
        { body: {} },
      ),
      editor("GET", "/api/backups", editorRoleDenied("backups")),
    ],
  },
  "content-sync": {
    dispatch: { handler: "content-sync", fn: "handleContentSyncRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/content-sync/channels"),
      admin("GET", "/api/content-sync/channels", {
        status: 200,
        success: true,
        dataKeys: ["channels"],
        check: (result) => {
          const data = result.body.data;
          expect(isRecord(data) && Array.isArray(data.channels), "sync channels array").toBe(true);
        },
      }),
      editor("GET", "/api/content-sync/channels", editorRoleDenied("content-sync")),
    ],
  },

  // ── Commerce & Forms ──────────────────────────────────────────────────────
  commerce: {
    dispatch: { handler: "commerce", fn: "handleCommerceRoutes" },
    dangerous: true,
    note: "Commerce is a public-prefix namespace for guest cart/checkout, but the optional plugin is disabled by default; the handler fails closed with 403 COMMERCE_DISABLED.",
    probes: [
      unauth("GET", "/api/commerce/cart", {
        status: 403,
        success: false,
        code: "COMMERCE_DISABLED",
        message: "Commerce plugin is not enabled.",
      }),
      admin("GET", "/api/commerce/cart", {
        status: 403,
        success: false,
        code: "COMMERCE_DISABLED",
        message: "Commerce plugin is not enabled.",
      }),
      editor("GET", "/api/commerce/cart", {
        status: 403,
        success: false,
        code: "COMMERCE_DISABLED",
        message: "Commerce plugin is not enabled.",
      }),
    ],
  },
  stripe: {
    dispatch: { handler: "commerce", fn: "handleStripeRoutes" },
    dangerous: true,
    note: "/api/stripe/config and /api/stripe/webhook are intentional public prefixes. The webhook rejects unsigned/unconfigured deliveries with 400 WEBHOOK_REJECTED.",
    probes: [
      unauth("GET", "/api/stripe/config", {
        status: 200,
        success: true,
        dataKeys: ["publishableKey"],
        check: (result) => {
          const data = result.body.data;
          expect(
            isRecord(data) && typeof data.publishableKey === "string",
            "publishableKey string",
          ).toBe(true);
          expect(isRecord(data) && data.publishableKey, "publishableKey is empty by default").toBe(
            "",
          );
        },
      }),
      admin("GET", "/api/stripe/config", {
        status: 200,
        success: true,
        dataKeys: ["publishableKey"],
      }),
      unauth(
        "POST",
        "/api/stripe/webhook",
        {
          status: 400,
          success: false,
          code: "WEBHOOK_REJECTED",
          message:
            /Stripe secret key not configured|Webhook secret not configured|Webhook rejected/,
        },
        {},
      ),
    ],
  },
  forms: {
    dispatch: { handler: "forms", fn: "handleFormsRoutes" },
    dangerous: true,
    note: "/api/forms is a public prefix: GET requires a session + collections:read inside the handler; POST is opt-in per collection (formEnabled) and unknown collections return a generic 404 FORM_NOT_FOUND.",
    probes: [
      unauth("GET", "/api/forms/__probe_missing__", {
        status: 401,
        success: false,
        code: "UNAUTHORIZED",
        message: "Authentication required to view form submissions",
      }),
      admin("GET", "/api/forms/__probe_missing__", {
        status: 404,
        success: false,
        code: "FORM_NOT_FOUND",
        message: "Form endpoint not found",
      }),
      editor("GET", "/api/forms/__probe_missing__", {
        status: 404,
        success: false,
        code: "FORM_NOT_FOUND",
        message: "Form endpoint not found",
      }),
      unauth(
        "POST",
        "/api/forms/__probe_missing__",
        {
          status: 404,
          success: false,
          code: "FORM_NOT_FOUND",
          message: "Form endpoint not found",
        },
        {},
      ),
      unauth(
        "POST",
        "/api/forms",
        {
          status: 400,
          success: false,
          code: "INVALID_COLLECTION",
          message: "Missing collection name for form endpoint",
        },
        {},
      ),
    ],
  },

  // ── Utility & Ops ─────────────────────────────────────────────────────────
  cache: {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/cache/stats"),
      admin("GET", "/api/cache/stats", {
        status: 200,
        success: true,
        dataKeys: ["hits", "misses", "evictions", "l1Size"],
      }),
      editor("GET", "/api/cache/stats", editorRoleDenied("cache")),
    ],
  },
  marketplace: {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/marketplace"),
      admin(
        "POST",
        "/api/marketplace/install",
        {
          status: 400,
          success: false,
          message: "itemId is required",
        },
        { body: {} },
      ),
      editor("POST", "/api/marketplace/install", editorRoleDenied("marketplace"), { body: {} }),
    ],
  },
  "version-check": {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    probes: [
      unauth("GET", "/api/version-check"),
      admin("GET", "/api/version-check", {
        status: 200,
        hasKeys: ["currentVersion", "updateAvailable", "checkedAt"],
        check: (result) => {
          expect(typeof result.body.currentVersion, "version-check currentVersion").toBe("string");
          expect(typeof result.body.updateAvailable, "version-check updateAvailable").toBe(
            "boolean",
          );
        },
      }),
      editor("GET", "/api/version-check", editorRoleDenied("version-check")),
    ],
  },
  "send-mail": {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/send-mail", UNAUTH, {}),
      admin(
        "POST",
        "/api/send-mail",
        {
          status: 400,
          success: false,
          message: "Missing required fields: to, subject",
        },
        { body: {} },
      ),
      editor("POST", "/api/send-mail", editorRoleDenied("send-mail"), { body: {} }),
    ],
  },
  trash: {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/trash"),
      admin("GET", "/api/trash", {
        status: 200,
        success: true,
        dataIsArray: true,
      }),
      editor("GET", "/api/trash", editorRoleDenied("trash")),
    ],
  },
  "remote-video": {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/remote-video", UNAUTH, {}),
      admin(
        "POST",
        "/api/remote-video",
        {
          status: 400,
          success: false,
          message: "URL required in valid JSON body",
        },
        { body: {} },
      ),
      editor("POST", "/api/remote-video", editorRoleDenied("remote-video"), { body: {} }),
    ],
  },
  debug: {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/debug"),
      admin("GET", "/api/debug", {
        status: 200,
        success: true,
        dataKeys: ["timestamp", "env", "version", "uptime", "tenantId", "user", "memory"],
      }),
      editor("GET", "/api/debug", EDITOR_INSUFFICIENT),
    ],
  },
  "openapi.json": {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("GET", "/api/openapi.json"),
      admin("GET", "/api/openapi.json", {
        status: 200,
        check: (result) => {
          expect(result.body.openapi, "OpenAPI version").toBe("3.1.0");
          expect(isRecord(result.body.paths), "OpenAPI paths object").toBe(true);
        },
      }),
      editor("GET", "/api/openapi.json", editorRoleDenied("openapi.json")),
    ],
  },
  seo: {
    dispatch: { handler: "utility", fn: "handleUtilityRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/seo/link-suggestions", UNAUTH, {}),
      admin(
        "POST",
        "/api/seo/link-suggestions",
        {
          status: 200,
          success: true,
          check: (result) => {
            expect(Array.isArray(result.body.suggestions), "SEO suggestions array").toBe(true);
          },
        },
        { body: {} },
      ),
      editor(
        "POST",
        "/api/seo/link-suggestions",
        {
          status: 200,
          success: true,
          check: (result) => {
            expect(Array.isArray(result.body.suggestions), "SEO suggestions array").toBe(true);
          },
        },
        { body: {} },
      ),
    ],
  },

  // ── Testing Harness (fail-closed in production) ───────────────────────────
  testing: {
    dispatch: { handler: "testing", fn: "handleTestingRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/testing", UNAUTH, { action: "ping" }),
      admin("POST", "/api/testing", TESTING_SECRET_MISSING, { body: { action: "ping" } }),
      editor("POST", "/api/testing", EDITOR_INSUFFICIENT, { body: { action: "ping" } }),
      testSecret(
        "POST",
        "/api/testing",
        { action: "ping" },
        {
          status: 200,
          success: true,
          hasKeys: ["success", "message"],
          check: (result) => {
            expect(result.body.message, "testing ping message").toBe("Testing API is online");
          },
        },
      ),
    ],
  },
  reset: {
    dispatch: { handler: "testing", fn: "handleTestingRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/reset", UNAUTH, { action: "ping" }),
      admin("POST", "/api/reset", TESTING_SECRET_MISSING, { body: { action: "ping" } }),
      editor("POST", "/api/reset", editorRoleDenied("reset"), { body: { action: "ping" } }),
    ],
  },
  seed: {
    dispatch: { handler: "testing", fn: "handleTestingRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/seed", UNAUTH, { action: "ping" }),
      admin("POST", "/api/seed", TESTING_SECRET_MISSING, { body: { action: "ping" } }),
      editor("POST", "/api/seed", editorRoleDenied("seed"), { body: { action: "ping" } }),
    ],
  },
  reinitialize: {
    dispatch: { handler: "testing", fn: "handleTestingRoutes" },
    dangerous: true,
    probes: [
      unauth("POST", "/api/reinitialize", UNAUTH, { action: "ping" }),
      admin("POST", "/api/reinitialize", TESTING_SECRET_MISSING, { body: { action: "ping" } }),
      editor("POST", "/api/reinitialize", editorRoleDenied("reinitialize"), {
        body: { action: "ping" },
      }),
    ],
  },
};
