/**
 * @file src/routes/api/[...path]/+server.ts
 * @description
 * Optimized API Gatekeeper using dynamic chunked dispatching and fail-closed endpoint authorization.
 */

import { logger } from "@utils/logger";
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
import {
  isPublicRoute,
  getUserCacheId,
  buildUserCacheKey,
  MUTATION_HTTP_METHODS,
  WRITE_HTTP_METHODS,
} from "@src/utils/hook-utils";
import { cacheService } from "@src/databases/cache/cache-service";
import { hasPermissionWithRoles, isMfaRequiredForUser } from "@src/databases/auth/permissions";
import {
  getStaticPermissionBit,
  hasPermissionBitmask,
} from "@src/databases/auth/permission-bitmask";
import {
  AUTHENTICATED_ENDPOINT_PERMISSION,
  resolvePermissionId,
} from "@src/databases/auth/permission-catalog";
import {
  DASHBOARD_READ_PERMISSION,
  SYSTEM_DASHBOARD_PERMISSION,
} from "@src/databases/auth/dashboard-access";
import { isSecureCookieContext, isAdmin } from "@src/databases/auth/constants";
import { evaluateSystemAdmin, recordSystemAdminAudit } from "@src/databases/auth/system-admin";
import { readSessionCookie } from "@utils/security/session-cookie";
import { pluginRouteRegistry } from "@src/plugins/plugin-route-registry";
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
import * as systemHandler from "./handlers/system";
import * as tokensHandler from "./handlers/tokens";
import * as mediaHandler from "./handlers/media";
import * as dashboardHandler from "./handlers/dashboard";
import { responseRequiresFieldRedaction } from "./field-redaction-gate";
import { ENDPOINT_PERMISSIONS } from "./endpoint-permissions";

// Dynamic handlers map for rarely-used/cold domains to keep initial memory footprint lean.
const DYNAMIC_HANDLERS: Record<string, () => Promise<any>> = {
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

const LOADED_HANDLERS: Record<string, any> = {
  collections: collectionsHandler,
  content: contentHandler,
  auth: authHandler,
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
  gdpr: { handler: "auth", fn: "handleGdprRoutes" },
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

// 🚀 Pre-compiled Sets for O(1) auth-path and self-service action checks
const EXEMPT_AUTH_ACTIONS = new Set([
  "me",
  "login",
  "logout",
  "oidc-logout",
  "oidc-login",
  "oidc-callback",
  "sso-providers",
  "frontchannel-logout",
  "backchannel-logout",
  "saml",
  "2fa",
]);
const EXEMPT_USER_MFA_ACTIONS = new Set(["me", "login", "logout", "2fa"]);
const SELF_PROFILE_ACTIONS = new Set([
  "update-user-attributes",
  "save-avatar",
  "delete-avatar",
  "verify-password",
]);

/**
 * Checks authorization for endpoints in a fail-closed manner.
 * When the session carries a 64-bit `permMask` (Phase 2 bitmask engine),
 * the hot inner path is a single `(mask & bit) !== 0n` CPU register operation.
 * Falls back to `hasPermissionWithRoles` for unmapped/dynamic permissions.
 */
// Exported with `_` prefix (SvelteKit route modules only allow `_`-prefixed
// custom exports) so the security-audit benchmark can measure the REAL
// dispatcher gate instead of a synthetic stand-in.
export function _checkEndpointPermission(
  user: any,
  roles: any[],
  method: string,
  namespace: string,
  segments: string[],
  sessionAmr?: string[],
  permMask?: bigint,
): boolean {
  // Check if endpoint is an exempt auth/2FA/logout path
  const action = segments[1];
  const isExemptAuthPath =
    (namespace === "auth" &&
      ((!action && method === "GET") ||
        (action !== undefined && (EXEMPT_AUTH_ACTIONS.has(action) || action.startsWith("2fa"))))) ||
    (namespace === "user" &&
      action !== undefined &&
      (EXEMPT_USER_MFA_ACTIONS.has(action) || action.startsWith("2fa")));

  // 🛡️ ROLE-BASED MFA ENFORCEMENT (P0):
  // If the user's role mandates MFA, verify that the session carries interactive MFA in AMR.
  if (!isExemptAuthPath && isMfaRequiredForUser(user, roles)) {
    const hasMfa = sessionAmr && (sessionAmr.includes("mfa") || sessionAmr.includes("webauthn"));
    if (!hasMfa) {
      throw new AppError(
        "Multi-Factor Authentication is required for your role.",
        403,
        "MFA_REQUIRED",
      );
    }
  }

  // 🚀 ADMIN FAST-PATH: System and super admins have all access
  if (isAdmin(user)) {
    return true;
  }

  // SCIM is enterprise-only
  if (namespace === "scim") {
    return false;
  }

  // User management endpoints
  // GDPR self-service: any authenticated user; handler enforces self-or-admin
  if (namespace === "gdpr") {
    return true;
  }

  // Forms public submission: POST /api/forms/:collection is unauthenticated (handler validates & rate-limits)
  if (namespace === "forms" && method === "POST") {
    return true;
  }

  if (namespace === "user" || namespace === "auth") {
    // Public / self endpoints are allowed by NAME only — a bare namespace root
    // (no action) is not public: POST /api/user creates accounts, so it must
    // fall through to the user:write check below (same for GET /api/user).
    if (action !== undefined && EXEMPT_AUTH_ACTIONS.has(action)) {
      return true;
    }
    // Bare `GET /api/auth` is self-service (returns only the caller's own session user).
    if (!action && namespace === "auth" && method === "GET") {
      return true;
    }
    // Role-matrix writes are admin-only (handler also fail-closes).
    if (action === "update-roles") {
      return false;
    }
    // If updating user attributes, verifying own password, or managing own avatar/sessions:
    if (action !== undefined && SELF_PROFILE_ACTIONS.has(action) && segments.length === 2) {
      return true;
    }
    if (action === "sessions") {
      return Boolean(user);
    }
    // Specific user routes: /api/user/[userId]
    // If modifying or reading own profile:
    if (segments.length >= 2 && segments[1] === user._id) {
      return true;
    }
    // Other user management endpoints require admin or user permissions
    const requiredPerm = method === "GET" ? "user:read" : "user:write";
    return hasPermissionWithRoles(user, requiredPerm, roles);
  }

  // The action's own permission is enforced by runAction, not collections:write.
  if (
    namespace === "collections" &&
    method === "POST" &&
    segments.length === 4 &&
    segments[2] === "actions" &&
    segments[3]
  ) {
    return !!user;
  }

  // Read-only admin-shell bootstrap endpoints needed by every authenticated role
  // (mutations on theme/widgets stay gated behind `system:settings` below).
  if (
    method === "GET" &&
    ((namespace === "theme" && action === "get-current-theme") ||
      (namespace === "widgets" && action === "active"))
  ) {
    return Boolean(user);
  }

  // Real-time content SSE stream: seeded editor/reviewer roles carry
  // `collections:read` (plural) while legacy/custom roles may carry
  // `collection:read` (singular). Per-event filtering in `sse-authorization.ts`
  // still enforces per-collection read access on every emitted event.
  if (method === "GET" && namespace === "content" && action === "events") {
    if (!user) return false;
    if (permMask !== undefined && permMask !== 0n) {
      const sseBit =
        getStaticPermissionBit("collections:read") | getStaticPermissionBit("collection:read");
      if (sseBit !== 0n) {
        return hasPermissionBitmask(permMask, sseBit);
      }
    }
    return (
      hasPermissionWithRoles(user, "collections:read", roles) ||
      hasPermissionWithRoles(user, "collection:read", roles)
    );
  }

  // Aborting one's own resumable upload is an upload capability, not a
  // delete capability: the TUS handler enforces session ownership.
  if (namespace === "media" && segments[1] === "tus" && method === "DELETE") {
    return !!user && hasPermissionWithRoles(user, "media:write", roles);
  }

  const mapping = ENDPOINT_PERMISSIONS[namespace];
  if (!mapping) {
    // Fail-closed: unmapped namespace
    return false;
  }

  const requiredPermission = resolvePermissionId(
    typeof mapping === "function" ? mapping(method) : mapping,
  );

  // Wildcard semantics for `API_PERMISSIONS` entries declared as `["*"]`:
  // authentication is required, no specific permission grant is.
  if (requiredPermission === AUTHENTICATED_ENDPOINT_PERMISSION) {
    return Boolean(user);
  }

  // A mapped permission is never satisfied by an anonymous caller, even when a
  // stray permMask reaches this helper.
  if (!user) return false;

  // The dashboard surface is granted by EITHER catalog id: the widget permission
  // the endpoint map names (`dashboard:read`) or the access grant every seeded
  // non-admin role carries (`system:dashboard`). Without the second id the
  // dashboard page loads for a seeded editor but every widget endpoint 403s —
  // see databases/auth/dashboard-access.ts.
  const dashboardAccess = requiredPermission === DASHBOARD_READ_PERMISSION;

  // 🚀 64-bit bitmask fast-path: single CPU register instruction when permMask present.
  // A ZERO mask is not authoritative: it is also what a session minted while the
  // role rows were unreadable carries. Fall through to the role check — the same
  // source the mask was derived from — which still denies a user with no grants.
  if (permMask !== undefined && permMask !== 0n) {
    const reqBit = dashboardAccess
      ? getStaticPermissionBit(DASHBOARD_READ_PERMISSION) |
        getStaticPermissionBit(SYSTEM_DASHBOARD_PERMISSION)
      : getStaticPermissionBit(requiredPermission);
    if (reqBit !== 0n) {
      return hasPermissionBitmask(permMask, reqBit);
    }
  }

  if (hasPermissionWithRoles(user, requiredPermission, roles)) return true;
  return dashboardAccess && hasPermissionWithRoles(user, SYSTEM_DASHBOARD_PERMISSION, roles);
}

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
  user: any,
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
  // task compresses this body once (br+gzip+zstd). The `compressed: {}` guard suppresses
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

  // 🚀 RESILIENCE: Always derive path from URL pathname to prevent route leakage/pollution in pooled servers
  const rawPath = url.pathname.replace(/^\/api\//, "");

  // 🚀 API VERSIONING: Strip /v1/ prefix for backward-compatible routing
  const versionedPath = rawPath.replace(/^v1\//, "");
  const segments = versionedPath.split("/").filter(Boolean);
  const namespace = segments[0];
  let user = locals.user;
  let tenantId = (locals.tenantId as string) || null;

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
      },
      { status: connected ? 200 : 533 }, // Use 533 to differentiate from standard 503 if needed
    );
  }

  // 🛡️ ADAPTER ACQUISITION: Optimized for speed
  let adapter = locals.dbAdapter as any;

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
      const sessionResult = await adapter.auth.getSessionTokenData(sessionId as any);

      let resolvedUser: any = null;
      if (sessionResult?.success && sessionResult.data) {
        const expiresAt = new Date(sessionResult.data.expiresAt).getTime();
        if (!Number.isNaN(expiresAt) && expiresAt > Date.now()) {
          const userResult = await adapter.auth.getUserById(sessionResult.data.user_id as any, {
            suppressErrorLog: true,
          });
          resolvedUser =
            userResult && typeof userResult === "object" && "success" in userResult
              ? userResult.data
              : userResult;
        }
      }

      if (resolvedUser) {
        user = resolvedUser;
        locals.user = resolvedUser;
        tenantId =
          (locals.tenantId as string) || ((resolvedUser as any).tenantId as string) || null;
        locals.tenantId = tenantId as any;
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
  if (namespace === "testing" && !(locals as any).__testBypass) {
    const { applyTestBypassFromRequest } = await import("@utils/test-bypass.server");
    if (applyTestBypassFromRequest(request, locals as App.Locals)) {
      if (!user) user = locals.user as any;
      tenantId = (locals.tenantId as string) || tenantId;
    }
  }

  // Fail-closed authentication
  const isPublic = isPublicRoute(url.pathname, (locals as any).__testBypass === true);
  const pluginMatch = pluginRouteRegistry.match(request.method, url.pathname);
  const pluginRoutePublic = pluginMatch?.requiredCapabilities === "public";
  if (!user && !isPublic && !pluginRoutePublic && request.method.toUpperCase() !== "OPTIONS") {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  // Fail-closed authorization (core namespaces). Plugin `{ type: "route" }`
  // entries skip ENDPOINT_PERMISSIONS and use requiredCapabilities instead.
  if (
    !isPublic &&
    !pluginMatch &&
    !(locals as any).__testBypass &&
    request.method.toUpperCase() !== "OPTIONS"
  ) {
    const roles = locals.roles || [];
    if (
      !_checkEndpointPermission(
        user,
        roles,
        request.method,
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
  const commerceMutation =
    namespace === "commerce" && MUTATION_HTTP_METHODS.has(request.method.toUpperCase());
  const stripeWebhook = namespace === "stripe" && segments[1] === "webhook";
  const isVerifiedTestMode =
    typeof process !== "undefined" &&
    process.env?.TEST_MODE === "true" &&
    (process.env?.NODE_ENV !== "production" ||
      Boolean(process.env?.TEST_API_SECRET) ||
      process.env?.ALLOW_TEST_MODE_IN_PROD === "true");
  if (
    (!isPublic || commerceMutation) &&
    !stripeWebhook &&
    !pluginRoutePublic &&
    !(locals as any).__testBypass &&
    !isVerifiedTestMode &&
    !(user as any)?.isApiKey &&
    !(user as any)?.isApiToken &&
    MUTATION_HTTP_METHODS.has(request.method.toUpperCase())
  ) {
    const isSecure = isSecureCookieContext(url.protocol, url.hostname);
    const csrfResult = validateCsrfForRequest(cookies, request, isSecure);
    if (!csrfResult.isValid)
      throw new AppError(`Security violation: ${csrfResult.error}`, 403, "CSRF_VIOLATION");
  }

  // --- Body Size Limit (prevents memory exhaustion) ---
  // A declared `Content-Length` is rejected before a single byte is read. A chunked
  // write carries none, so there the ceiling is enforced on the bytes actually
  // received — otherwise every `request.json()` / `request.formData()` below would
  // buffer an unbounded body into heap.
  let routedEvent = event;
  if (WRITE_HTTP_METHODS.has(request.method) && request.body) {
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
  if (request.method === "GET") {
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
      const tenantKey = String(tenantId || "default");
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

  let handlerModule = LOADED_HANDLERS[config.handler];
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

  const response = await fn(routedEvent, cms, tenantId as DatabaseId, segments);

  if (!(response instanceof Response)) {
    throw new AppError(
      `API Error: Handler for "${rawPath}" did not return a valid Response.`,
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
  if (request.method === "GET" && response.status === 200 && !isStreaming && !isChunkedExport) {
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
