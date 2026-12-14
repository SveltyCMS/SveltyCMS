/**
 * @file src/routes/api/[...path]/+server.ts
 * @description
 * Optimized API Gatekeeper using dynamic chunked dispatching and fail-closed endpoint authorization.
 */

import { logger } from "@utils/logger";
import { normalizeHttpMethod } from "@utils/http/method";
import { getFastLaneLiveness } from "@src/hooks/fast-lane-liveness";
import { mergeResponseHeaders } from "./response-headers";
import { json, type RequestEvent } from "@sveltejs/kit";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { apiHandler } from "@utils/api-handler";
import {
  API_MAX_BODY_SIZE_BYTES,
  bodyTooLargeMessage,
  boundApiRequestBody,
  isStreamingBodyRoute,
  readBoundedApiBody,
} from "@utils/api-body-limits";
import { AppError, raise } from "@utils/error-handling";
import { getDb, getDbInitPromise, isDbConnected } from "@src/databases/db";
import { getOverallState, isSystemReady } from "@src/stores/system/state.svelte.ts";
import { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/content/types";
import type { User } from "@src/databases/auth/types";
import {
  getUserCacheId,
  buildUserCacheKey,
  MUTATION_HTTP_METHODS,
  WRITE_HTTP_METHODS,
} from "@src/utils/hook-utils";
import { cacheService } from "@src/databases/cache/cache-service";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { isSecureCookieContext, isAdmin } from "@src/databases/auth/constants";
import {
  checkEndpointPermission as _checkEndpointPermission,
  resolveApiRoute,
} from "@src/databases/auth/endpoint-authorization";
import { evaluateSystemAdmin, recordSystemAdminAudit } from "@src/databases/auth/system-admin";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  responseCache,
  buildUserResponseCacheKey,
  generateContentEtag,
  collectionResponseCacheTags,
} from "@src/services/cache/response-cache";
import { assertTenantRequired } from "@utils/security/tenant-required.server";

// Static ESM binding for hot domain handlers (collections, content, auth, system, tokens, media, dashboard)
// eliminates dynamic import resolution overhead entirely on 95%+ of API traffic.
import { isChunkedExportResponse, isStreamingResponse } from "./handlers/streaming";
// Namespace imports on purpose: each handler module is registered wholesale as a dispatcher
// surface in `namespaceHandlers` below. Converting these to named imports would mean listing
// every export of seven modules for no runtime or bundle benefit (server-only route).
import * as collectionsHandler from "./handlers/collections";
import * as contentHandler from "./handlers/content";
import * as authHandler from "./handlers/auth";
import * as authUsersHandler from "./handlers/auth-users";
import * as systemHandler from "./handlers/system";
import * as tokensHandler from "./handlers/tokens";
import * as mediaHandler from "./handlers/media";
import * as dashboardHandler from "./handlers/dashboard";
import { responseRequiresFieldRedaction } from "./field-redaction-gate";
import { ENDPOINT_PERMISSIONS } from "./endpoint-permissions";
import { resolvePluginTenantKey } from "@src/plugins/tenant-key";

/** Shared dispatcher signature every handler module exposes by config `fn` name. */
type ApiHandler = (
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  segments: string[],
) => Promise<Response>;

/** Handler module namespace, resolved by export name after a dynamic import. */
type ApiHandlerModule = Record<string, unknown>;

// Dynamic handlers map for rarely-used/cold domains to keep initial memory footprint lean.
const DYNAMIC_HANDLERS: Record<string, () => Promise<ApiHandlerModule>> = {
  "virtual-collections": () => import("./handlers/virtual-collections"),
  scim: () => import("./handlers/scim"),
  testing: () => import("./handlers/testing"),
  utility: () => import("./handlers/utility"),
  setup: () => import("./handlers/setup"),
  config: () => import("./handlers/config"),
  "content-transfer": () => import("./handlers/content-transfer"),
  migrations: () => import("./handlers/migrations"),
  backups: () => import("./handlers/backups"),
  "content-sync": () => import("./handlers/content-sync"),
  commerce: () => import("./handlers/commerce"),
  forms: () => import("./handlers/forms"),
};

const LOADED_HANDLERS: Record<string, ApiHandlerModule> = {
  collections: collectionsHandler,
  content: contentHandler,
  auth: authHandler,
  "auth-users": authUsersHandler,
  system: systemHandler,
  tokens: tokensHandler,
  media: mediaHandler,
  dashboard: dashboardHandler,
};

// Map domain namespaces to the correct handler module
const NAMESPACE_CONFIG: Record<string, { handler: string; fn: string }> = {
  auth: { handler: "auth", fn: "handleAuthUserRoutes" },
  user: { handler: "auth", fn: "handleAuthUserRoutes" },
  permission: { handler: "auth", fn: "handlePermissionRoutes" },
  collections: { handler: "collections", fn: "handleCollectionsRoutes" },
  "virtual-collections": {
    handler: "virtual-collections",
    fn: "handleVirtualCollectionsRoutes",
  },
  content: { handler: "content", fn: "handleContentRoutes" },
  "content-structure": { handler: "content", fn: "handleContentRoutes" },
  widgets: { handler: "system", fn: "handleSystemRoutes" },
  dashboard: { handler: "dashboard", fn: "handleDashboardRoutes" },
  media: { handler: "media", fn: "handleMediaRoutes" },
  scim: { handler: "scim", fn: "handleScimRoutes" },
  search: { handler: "content", fn: "handleContentRoutes" },
  events: { handler: "content", fn: "handleContentRoutes" },
  system: { handler: "system", fn: "handleSystemRoutes" },
  settings: { handler: "system", fn: "handleSettingsRoutes" },
  "system-settings": { handler: "system", fn: "handleSettingsRoutes" },
  importer: { handler: "content-transfer", fn: "handleImporterRoutes" },
  ai: { handler: "system", fn: "handleAiRoutes" },
  "ai-builder": { handler: "system", fn: "handleAiBuilderRoutes" },
  automations: { handler: "system", fn: "handleAutomationRoutes" },
  workflows: { handler: "system", fn: "handleWorkflowRoutes" },
  setup: { handler: "setup", fn: "handleSetupRoutes" },
  export: { handler: "system", fn: "handleExportRoutes" },
  import: { handler: "system", fn: "handleImportRoutes" },
  metrics: { handler: "system", fn: "handleSystemRoutes" },
  telemetry: { handler: "system", fn: "handleSystemRoutes" },
  security: { handler: "system", fn: "handleSystemRoutes" },
  theme: { handler: "system", fn: "handleThemeRoutes" },
  "system-preferences": { handler: "system", fn: "handlePreferenceRoutes" },
  health: { handler: "system", fn: "handleHealthRoutes" },
  token: { handler: "tokens", fn: "handleTokenRoutes" },
  "website-tokens": { handler: "tokens", fn: "handleTokenRoutes" },
  "get-tokens-provided": { handler: "auth", fn: "handleAuthUserRoutes" },
  testing: { handler: "testing", fn: "handleTestingRoutes" },
  reset: { handler: "testing", fn: "handleTestingRoutes" },
  seed: { handler: "testing", fn: "handleTestingRoutes" },
  reinitialize: { handler: "testing", fn: "handleTestingRoutes" },
  cache: { handler: "utility", fn: "handleUtilityRoutes" },
  marketplace: { handler: "utility", fn: "handleUtilityRoutes" },
  "version-check": { handler: "utility", fn: "handleUtilityRoutes" },
  "send-mail": { handler: "utility", fn: "handleUtilityRoutes" },
  trash: { handler: "utility", fn: "handleUtilityRoutes" },
  "remote-video": { handler: "utility", fn: "handleUtilityRoutes" },
  remoteVideo: { handler: "utility", fn: "handleUtilityRoutes" },
  debug: { handler: "utility", fn: "handleUtilityRoutes" },
  "openapi.json": { handler: "utility", fn: "handleUtilityRoutes" },
  database: { handler: "system", fn: "handleDatabaseRoutes" },
  logs: { handler: "system", fn: "handleLogsRoutes" },
  "api-keys": { handler: "tokens", fn: "handleApiKeyRoutes" },
  webhooks: { handler: "system", fn: "handleWebhookRoutes" },
  "system-webhooks": { handler: "system", fn: "handleWebhookRoutes" },
  "system-virtual-folder": {
    handler: "system",
    fn: "handleSystemVirtualFolderRoutes",
  },
  systemVirtualFolder: {
    handler: "system",
    fn: "handleSystemVirtualFolderRoutes",
  },
  version: { handler: "system", fn: "handleVersionRoutes" },
  graphql: { handler: "content", fn: "handleGraphqlRoutes" },
  "system-jobs": { handler: "system", fn: "handleSystemJobRoutes" },

  // Data Operations (Phase 1)
  config: { handler: "config", fn: "handleConfigRoutes" },
  "content-export": { handler: "content-transfer", fn: "handleContentExportRoutes" },
  "content-import": { handler: "content-transfer", fn: "handleContentImportRoutes" },
  migrations: { handler: "migrations", fn: "handleMigrationRoutes" },
  importers: { handler: "content-transfer", fn: "handleImporterRoutes" },
  backups: { handler: "backups", fn: "handleBackupRoutes" },
  "content-sync": { handler: "content-sync", fn: "handleContentSyncRoutes" },

  // Plugin Settings (encrypted, per-tenant, per-plugin)
  "plugin-settings": { handler: "system", fn: "handlePluginSettingsRoutes" },

  // GDPR Right to Access / Erasure (self or admin)
  gdpr: { handler: "auth-users", fn: "handleGdprRoutes" },
  commerce: { handler: "commerce", fn: "handleCommerceRoutes" },
  stripe: { handler: "commerce", fn: "handleStripeRoutes" },
  seo: { handler: "utility", fn: "handleUtilityRoutes" },
  chat: { handler: "system", fn: "handleAiRoutes" },
  forms: { handler: "forms", fn: "handleFormsRoutes" },

  // Deprecated Aliases
  "import-data": { handler: "content-transfer", fn: "handleImporterRoutes" },
  config_sync: { handler: "config", fn: "handleConfigRoutes" },
  "config-sync": { handler: "config", fn: "handleConfigRoutes" },
};

// 🚀 Pre-compiled Map for O(1) instant namespace lookup
const NAMESPACE_MAP = new Map<string, { handler: string; fn: string }>(
  Object.entries(NAMESPACE_CONFIG),
);

// The gate itself lives in `@src/databases/auth/endpoint-authorization` so this
// dispatcher and the API hook share ONE implementation. Imported under its
// historical `_`-prefixed name and re-exported for the security-audit benchmark
// and unit tests; SvelteKit still accepts the export because of that prefix.
export { _checkEndpointPermission };

// ✨ CACHED SDK: Reusable instance to prevent object churn
let sharedCMS: LocalCMS | null = null;

// Cacheable top-level API namespaces for GET turbo-cache warming (O(1) Set lookup).
const CACHEABLE_GET_NAMESPACES = new Set([
  "collections",
  "content",
  "settings",
  "system",
  "schema",
  "navigation",
  "themes",
  "config",
]);

/** Populate L1 turbo cache with tag indexing, reusing already-parsed route segments. */
function warmDispatcherTurboCache(
  locals: App.Locals,
  url: URL,
  segments: string[],
  user: User | null,
  tenantId: string | null,
  body: string,
  etag: string,
  isPublic: boolean,
  contentType: string,
): void {
  if (segments[0] === "workflows") return;
  const userIdStr = getUserCacheId(user);
  const turboKey = buildUserResponseCacheKey(url.pathname, url.search, userIdStr);
  const colName =
    segments.length >= 2 && (segments[0] === "collections" || segments[0] === "content")
      ? segments[1]
      : null;
  const entityDocId =
    segments.length >= 3 && segments[2] !== "list" && segments[2] !== "search" ? segments[2] : null;
  const { tags, skipSharedL1 } = collectionResponseCacheTags(colName, entityDocId);

  // Authenticated JSON GETs flow back through handleApiRequests, whose fire-and-forget
  // task compresses this body once (the negotiated encoding). The `compressed: {}` guard suppresses
  // duplicate internal compression; public routes skip it because dispatcher is their sole compressor.
  const needsVariantGuard =
    !isPublic && contentType.includes("application/json") && Buffer.byteLength(body, "utf8") > 1024;
  locals.__dispatcherTurboWrite = true;
  responseCache.set(
    turboKey,
    needsVariantGuard ? { body, etag, compressed: {} } : { body, etag },
    300_000,
    tenantId,
    { tags, skipSharedL1 },
  );
}

// 🚀 Pre-allocated response headers for hot paths (avoids per-request Headers() allocation)
const _jsonHeaders = Object.freeze({ "Content-Type": "application/json" });
const _noCacheHeaders = Object.freeze({
  "Cache-Control": "private, must-revalidate",
  "X-API-Version": "1",
});

/**
 * Main API Dispatcher - Exported for internal testing only
 */
export const _handler = async (event: RequestEvent) => {
  if (process.env.BENCHMARK_DEBUG === "true") logger.debug(`🔥 Dispatcher: ${event.url.pathname}`);
  const { request, url, locals, cookies } = event;
  // One normalization per request: `hooks.server.ts` sets this before the
  // classifier. Direct handler invocations (tests) fall back to the raw method.
  const method = locals.__method ?? normalizeHttpMethod(request.method);

  // 🚀 SINGLE ROUTE RESOLVE: reuse the memoised per-request parse/public/plugin
  // facts computed by `handle-api-requests` (or compute once on direct calls).
  // Re-derives automatically if `__testBypass` flips below.
  let apiRoute = resolveApiRoute(locals, method, url.pathname);
  const segments = apiRoute.segments;
  const namespace = apiRoute.namespace;
  let user = locals.user;
  let tenantId: DatabaseId | null = locals.tenantId || null;

  // 🔒 TENANT BACKSTOP: adopt the authenticated user's own tenant when the request-
  // scoped tenant was not resolved. This mirrors the post-session bind in the auth
  // hook (handle-authentication.ts) and covers the warm turbo-auth fast-path, which
  // returns with the cached tenant (possibly null) before that bind runs. Without it,
  // fail-closed namespaces (e.g. /api/token) reject a legitimately authenticated
  // request as TENANT_REQUIRED. A user is only ever scoped to their own tenant, so
  // this does not weaken isolation; requests with neither a tenant nor an owner stay
  // rejected.
  const ownerTenantId = user?.tenantId;
  if (!tenantId && ownerTenantId) {
    tenantId = ownerTenantId;
    locals.tenantId = ownerTenantId;
  }

  // RULE: cross-tenant override is master-only and server-owned. The decision
  // is made once in `evaluateSystemAdmin` (admin flag + no tenant binding + a
  // global admin role ROW) — never from the client-writable role string. Shared
  // with GraphQL, so the two transports cannot drift.
  if (url.searchParams.has("tenantId")) {
    const candidateTenant = url.searchParams.get("tenantId")!;
    const decision = evaluateSystemAdmin(user, locals.roles);
    const isCrossTenant = candidateTenant !== String(tenantId ?? "");
    if (!decision.isSystemAdmin || !/^[A-Za-z0-9_-]{1,64}$/.test(candidateTenant)) {
      if (isCrossTenant) {
        await recordSystemAdminAudit({
          action: "cross_tenant_access",
          result: "failure",
          actor: user,
          targetTenantId: candidateTenant,
          path: url.pathname,
          details: { reason: decision.reason, code: "FORBIDDEN_OR_INVALID_TENANT" },
        });
      }
      throw new AppError(
        !decision.isSystemAdmin ? "Forbidden: Cannot override tenantId" : "Invalid tenantId format",
        !decision.isSystemAdmin ? 403 : 400,
        !decision.isSystemAdmin ? "FORBIDDEN" : "INVALID_TENANT_ID",
      );
    }
    if (isCrossTenant) {
      await recordSystemAdminAudit({
        action: "cross_tenant_access",
        result: "success",
        actor: user,
        targetTenantId: candidateTenant,
        path: url.pathname,
      });
    }
    tenantId = candidateTenant as DatabaseId;
    locals.tenantId = candidateTenant as DatabaseId;
  }

  if (!namespace) return new Response("Not Found", { status: 404 });

  // Note: CORS OPTIONS preflight is handled by a SINGLE canonical path — the
  // turbo-pipeline preflight exit — which runs before this dispatcher for every
  // `/api/` request. No preflight logic lives here (or in any handler).

  // 🚀 HYPER-TURBO: Direct Health Check
  // Public payload stays minimal — no memory/resilience/dbType disclosure.
  if (namespace === "system" && segments[1] === "health") {
    const connected = isDbConnected();
    // 🔴 READINESS TRUTHFULNESS (2026-09-28): DB presence alone is not readiness —
    // the same fix as the turbo pipeline's `buildHealthResponse` (same predicate:
    // derived overall state + strict `ready`).
    const overallState = getOverallState();
    const ready = isSystemReady();
    return json(
      {
        status: ready ? "healthy" : "initializing",
        overallStatus: overallState,
        ready,
        database: connected,
        uptime: process.uptime(),
        timestamp: Date.now(),
        lanes: getFastLaneLiveness(),
      },
      { status: connected ? 200 : 533 }, // Use 533 to differentiate from standard 503 if needed
    );
  }

  // 🛡️ ADAPTER ACQUISITION: Optimized for speed
  let adapter = locals.dbAdapter;

  // 🚀 HARDENING: If adapter is missing or disconnected (e.g. after reinitialize), refresh it
  if (!adapter || (typeof adapter.isConnected === "function" && !adapter.isConnected())) {
    if (!isDbConnected()) {
      await getDbInitPromise();
    }
    adapter = getDb();
  }

  if (!adapter) throw new AppError("Database unavailable", 503);

  // 🚀 MEMORY OPTIMIZATION: Reuse CMS instance to prevent garbage collector pressure
  if (!sharedCMS || sharedCMS.db !== adapter) {
    sharedCMS = new LocalCMS(adapter);
  }
  const cms = sharedCMS;

  // Last-chance session hydration for requests that carry a valid session cookie
  // but arrive before upstream auth middleware has populated locals.user.
  if (!user) {
    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    const sessionId = readSessionCookie(cookies, isSecure);

    if (sessionId && adapter?.auth?.getSessionTokenData && adapter?.auth?.getUserById) {
      // Brand boundary: the cookie value is an opaque session id that the auth
      // store indexes by `DatabaseId`; nothing is narrowed from user input here.
      const sessionResult = await adapter.auth.getSessionTokenData(sessionId as DatabaseId);

      let resolvedUser: User | null = null;
      if (sessionResult?.success && sessionResult.data) {
        const expiresAt = new Date(sessionResult.data.expiresAt).getTime();
        if (!Number.isNaN(expiresAt) && expiresAt > Date.now()) {
          const userResult = await adapter.auth.getUserById(sessionResult.data.user_id, {
            suppressErrorLog: true,
          });
          resolvedUser = userResult.success ? userResult.data : null;
        }
      }

      if (resolvedUser) {
        user = resolvedUser;
        locals.user = resolvedUser;
        tenantId = locals.tenantId || resolvedUser.tenantId || null;
        locals.tenantId = tenantId;
      }
    }
  }

  // 🧪 TEST-MODE BYPASS: Allow E2E/integration testing endpoints to bypass auth
  // when x-test-mode and x-test-secret headers are present and valid.
  // This is a defense-in-depth layer beneath the turbo-pipeline bypass,
  // ensuring testing endpoints work even when the turbo pipeline hasn't
  // populated locals (e.g., early in server startup or after hot-reload).
  //
  // ⚠️ Always apply for the testing namespace so x-test-tenant-id is
  // respected even when an authenticated user session already exists
  // (tenant-isolation tests need per-request tenant header overrides).
  if (namespace === "testing" && !locals.__testBypass) {
    const { applyTestBypassFromRequest } = await import("@utils/test-bypass.server");
    if (applyTestBypassFromRequest(request, locals)) {
      if (!user) user = locals.user;
      tenantId = locals.tenantId || tenantId;
    }
  }

  // Fail-closed authentication — refresh `apiRoute` only if `__testBypass` flipped above.
  if (apiRoute.testBypass !== (locals.__testBypass === true)) {
    apiRoute = resolveApiRoute(locals, method, url.pathname);
  }
  const isPublic = apiRoute.isPublic;
  const pluginMatch = apiRoute.pluginMatch;
  const pluginRoutePublic = pluginMatch?.requiredCapabilities === "public";
  if (!user && !isPublic && !pluginRoutePublic && apiRoute.method !== "OPTIONS") {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  // Fail-closed authorization (core namespaces). Plugin `{ type: "route" }`
  // entries skip ENDPOINT_PERMISSIONS and use requiredCapabilities instead.
  if (
    !locals.__endpointAuthorized &&
    !isPublic &&
    !pluginMatch &&
    !locals.__testBypass &&
    method !== "OPTIONS"
  ) {
    // Fallback for requests that did not pass `handle-api-requests` (fast
    // lanes, plugin routes, test bypass, no hydrated roles). The hook evaluates
    // this same shared gate once and sets `__endpointAuthorized`; when it did,
    // this block is skipped — one evaluation per request, never two.
    const roles = locals.roles || [];
    if (
      !_checkEndpointPermission(
        user,
        roles,
        method,
        namespace,
        segments,
        locals.sessionAmr,
        locals.permMask,
      )
    ) {
      throw new AppError("Forbidden: Insufficient permissions", 403, "FORBIDDEN");
    }
  }

  // 🔒 TENANT FAIL-CLOSED (request boundary): a tenant-owned namespace must never
  // be served while MULTI_TENANT is on and the request resolved no tenant. A `null`
  // tenant reaches the DB layer as the *explicit global scope* (`tenantId IS NULL`),
  // so /api/collections, /api/content, /api/webhooks … would silently read the
  // global layer instead of being rejected. Global/system namespaces (health,
  // theme, settings/public, version, …) are not in the gated set, and safe-query's
  // documented explicit-global-scope read is untouched. Hot path: one truthiness
  // check when a tenant is bound; no allocation on either branch.
  assertTenantRequired(tenantId, namespace);

  // --- CSRF Protection ---
  // Guest commerce mutations are public but still CSRF-gated. Stripe webhooks
  // and plugin routes declared `requiredCapabilities: "public"` use their own
  // authenticity check (signature, etc.).
  const commerceMutation = namespace === "commerce" && MUTATION_HTTP_METHODS.has(method);
  const stripeWebhook = namespace === "stripe" && segments[1] === "webhook";
  if (
    (!isPublic || commerceMutation) &&
    !stripeWebhook &&
    !pluginRoutePublic &&
    !locals.__testBypass &&
    !user?.isApiKey &&
    !user?.isApiToken &&
    MUTATION_HTTP_METHODS.has(method)
  ) {
    // Only mutations reach this branch, so the env probe below (three
    // `process.env` reads) is no longer paid by every read request.
    const isVerifiedTestMode =
      typeof process !== "undefined" &&
      process.env?.TEST_MODE === "true" &&
      (process.env?.NODE_ENV !== "production" ||
        Boolean(process.env?.TEST_API_SECRET) ||
        process.env?.ALLOW_TEST_MODE_IN_PROD === "true");
    if (!isVerifiedTestMode) {
      const isSecure = isSecureCookieContext(url.protocol, url.hostname);
      const csrfResult = validateCsrfForRequest(cookies, request, isSecure);
      if (!csrfResult.isValid)
        throw new AppError(`Security violation: ${csrfResult.error}`, 403, "CSRF_VIOLATION");
    }
  }

  // --- Body Size Limit (prevents memory exhaustion) ---
  // A declared `Content-Length` is rejected before a single byte is read. A chunked
  // write carries none, so there the ceiling is enforced on the bytes actually
  // received — otherwise every `request.json()` / `request.formData()` below would
  // buffer an unbounded body into heap.
  let routedEvent = event;
  if (WRITE_HTTP_METHODS.has(method) && request.body) {
    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null) {
      const contentLength = parseInt(declaredLength, 10);
      if (contentLength > API_MAX_BODY_SIZE_BYTES) {
        raise(413, bodyTooLargeMessage(contentLength), "PAYLOAD_TOO_LARGE");
      }
    } else if (isStreamingBodyRoute(namespace, segments[1])) {
      // Undrained hand-off: the media route's multipart parser streams the bytes itself.
      routedEvent = { ...event, request: boundApiRequestBody(request) };
    } else {
      routedEvent = { ...event, request: await readBoundedApiBody(request) };
    }
  }

  // 🚀 PERFORMANCE: L1 Synchronous Cache Hit AFTER Auth — pre-computed ETag avoids re-hash
  if (method === "GET") {
    const userIdStr = getUserCacheId(user);
    const dispatchCacheKey = buildUserCacheKey(url.pathname, url.search, userIdStr);
    const cached = cacheService.getSync?.(dispatchCacheKey, tenantId);
    if (cached) {
      // Per-request cache HIT is debug-only (default info/prod error stay quiet)
      // Cache tuple { body, etag } — pre-computed, zero hash overhead
      if (typeof cached === "object" && cached !== null && "body" in cached && "etag" in cached) {
        const entry = cached as { body: string; etag: string; buffer?: Uint8Array };
        return new Response((entry.buffer ?? entry.body) as BodyInit, {
          headers: { ..._jsonHeaders, "X-Cache": "HIT-L1", ETag: entry.etag },
        });
      }
      // Legacy: plain string body
      if (typeof cached === "string") {
        return new Response(cached, {
          headers: { ..._jsonHeaders, "X-Cache": "HIT-L1" },
        });
      }
      return json(cached, {
        headers: { ..._jsonHeaders, "X-Cache": "HIT-L1" },
      });
    }
  }

  const config = NAMESPACE_MAP.get(namespace);
  if (!config) {
    if (pluginMatch) {
      const { pluginRegistry } = await import("@src/plugins/registry");
      const tenantKey = resolvePluginTenantKey(tenantId);
      const state = await pluginRegistry.getPluginState(pluginMatch.pluginId, tenantKey);
      const enabled = state
        ? state.enabled
        : (pluginRegistry.get(pluginMatch.pluginId)?.metadata?.enabled ?? false);
      if (!enabled) {
        throw new AppError(
          `Plugin '${pluginMatch.pluginId}' is not enabled`,
          403,
          "PLUGIN_DISABLED",
        );
      }
      const caps = pluginMatch.requiredCapabilities;
      if (caps !== "public") {
        if (!user) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
        const roles = locals.roles || [];
        const isAdminUser = isAdmin(user);
        if (!isAdminUser && Array.isArray(caps) && caps.length > 0) {
          const ok = caps.every((cap) => hasPermissionWithRoles(user, cap, roles));
          if (!ok) throw new AppError("Forbidden: Insufficient permissions", 403, "FORBIDDEN");
        }
      }
      return pluginMatch.handler(routedEvent);
    }
    // Fail-closed: unknown namespaces are Forbidden (not 404).
    throw new AppError(`API Namespace "/api/${namespace}" not found`, 403, "NAMESPACE_FORBIDDEN");
  }

  let handlerModule: ApiHandlerModule | undefined = LOADED_HANDLERS[config.handler];
  if (!handlerModule && DYNAMIC_HANDLERS[config.handler]) {
    handlerModule = await DYNAMIC_HANDLERS[config.handler]();
    LOADED_HANDLERS[config.handler] = handlerModule;
  }
  const fn = handlerModule?.[config.fn];

  if (typeof fn !== "function") {
    throw new AppError(
      `API Endpoint for namespace "/api/${namespace}" is not enabled or available in this environment`,
      404,
      "API_ENDPOINT_NOT_AVAILABLE",
    );
  }

  // Dynamic dispatch: the export name is data-driven, so the callable is
  // asserted to the shared dispatcher signature after the `typeof` guard.
  const response = await (fn as ApiHandler)(routedEvent, cms, tenantId as DatabaseId, segments);

  if (!(response instanceof Response)) {
    throw new AppError(
      `API Error: Handler for "${url.pathname}" did not return a valid Response.`,
      500,
      "INVALID_HANDLER_RESPONSE",
    );
  }

  // 🚀 ETag SUPPORT: Conditional request handling for cache-efficient GET responses
  // Skip ETag for streaming responses (SSE) and non-200 responses
  const contentType = response.headers.get("content-type") || "";
  const isStreaming = isStreamingResponse(response);
  const isChunkedExport = isChunkedExportResponse(response);

  // ⚡ CONTENT-BASED ETag & Turbo Cache: single unified path for stashed + streamed GET 200s.
  if (method === "GET" && response.status === 200 && !isStreaming && !isChunkedExport) {
    const stashedBody = locals.apiBody;
    if (stashedBody) {
      const existingEtag = response.headers.get("etag") || response.headers.get("ETag") || "";
      const hasCollectionEtag = existingEtag.startsWith('W/"cv1|');
      const contentEtag = hasCollectionEtag ? existingEtag : generateContentEtag(stashedBody);

      if (
        user &&
        namespace !== "workflows" &&
        !responseRequiresFieldRedaction(segments, user, locals.isAdmin === true)
      ) {
        warmDispatcherTurboCache(
          locals,
          url,
          segments,
          user,
          tenantId,
          stashedBody,
          contentEtag,
          isPublic,
          contentType,
        );
      }

      const ifNoneMatch = request.headers.get("if-none-match");
      if (ifNoneMatch === contentEtag || ifNoneMatch === "*") {
        return new Response(null, {
          status: 304,
          headers: {
            ..._noCacheHeaders,
            ETag: contentEtag,
            "X-Cache": hasCollectionEtag ? "COL-304" : "CONTENT-304",
          },
        });
      }

      response.headers.set("ETag", contentEtag);
      response.headers.set("X-API-Version", "1");
      if (!hasCollectionEtag) {
        response.headers.set("X-Cache", "CONTENT-ETAG");
      }
      return response;
    }

    const responseBody = await response.text();
    const etag = responseBody ? generateContentEtag(responseBody) : "";

    if (
      etag &&
      CACHEABLE_GET_NAMESPACES.has(namespace) &&
      !responseRequiresFieldRedaction(segments, user, locals.isAdmin === true)
    ) {
      warmDispatcherTurboCache(
        locals,
        url,
        segments,
        user,
        tenantId,
        responseBody,
        etag,
        isPublic,
        contentType,
      );
    }

    if (etag) {
      const ifNoneMatch = request.headers.get("if-none-match");
      if (ifNoneMatch === etag || ifNoneMatch === "*") {
        return new Response(null, {
          status: 304,
          headers: { ..._noCacheHeaders, ETag: etag },
        });
      }

      const respHeaders: Record<string, string> = { ..._noCacheHeaders, ETag: etag };
      mergeResponseHeaders(respHeaders, response.headers);
      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: respHeaders,
      });
    }

    const fallbackHeaders: Record<string, string> = { ..._noCacheHeaders };
    mergeResponseHeaders(fallbackHeaders, response.headers);
    return new Response(responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: fallbackHeaders,
    });
  }

  // Streaming or non-GET/non-200: add API version header, return response as-is
  response.headers.set("X-API-Version", "1");
  return response;
};

export const GET = apiHandler(_handler);
export const POST = apiHandler(_handler);
export const PUT = apiHandler(_handler);
export const PATCH = apiHandler(_handler);
export const DELETE = apiHandler(_handler);
export const OPTIONS = apiHandler(_handler);

/**
 * Frozen list of catch-all API namespaces (for ownership / completeness tests).
 * Underscore prefix required by SvelteKit (+server only allows HTTP handlers
 * or `_`-prefixed private exports).
 * When you add a namespace to NAMESPACE_CONFIG, unit ownership inventory will fail
 * until a test owner is declared in tests/unit/api/namespace-ownership.test.ts.
 */
export const _API_NAMESPACE_KEYS: readonly string[] = Object.freeze(Object.keys(NAMESPACE_CONFIG));

/**
 * Frozen ENDPOINT_PERMISSIONS map for completeness tests. Namespaces that are
 * public, setup-gated, or test-bypass stay unmapped on purpose (fail-closed).
 */
export const _ENDPOINT_PERMISSIONS: typeof ENDPOINT_PERMISSIONS = ENDPOINT_PERMISSIONS;
