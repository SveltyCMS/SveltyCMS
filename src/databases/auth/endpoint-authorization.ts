/**
 * @file src/databases/auth/endpoint-authorization.ts
 * @description Fail-closed endpoint authorization shared by the API request hook
 * and the catch-all dispatcher.
 *
 * The gate is evaluated ONCE per request: `handle-api-requests` calls it and
 * records `locals.__endpointAuthorized`; the dispatcher keeps the same call as a
 * fallback for requests that did not pass the hook (plugin routes, test bypass,
 * requests without a hydrated role list). One implementation, one decision.
 */

import { AppError } from "@utils/error-handling";
import { normalizeHttpMethod } from "@utils/http/method";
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
import { isAdmin } from "@src/databases/auth/constants";
import { ENDPOINT_PERMISSIONS } from "@src/routes/api/[...path]/endpoint-permissions";
import { isPublicRoute } from "@utils/hook-utils";
import { pluginRouteRegistry, type MatchedPluginRoute } from "@src/plugins/plugin-route-registry";

/**
 * Dispatcher-style path split: strips the `/api/` mount and the optional `/v1`
 * version prefix. Shared so the hook and the dispatcher derive the same
 * namespace/segments for the gate.
 */
function parseApiSegments(pathname: string): string[] {
  let start = pathname.startsWith("/api/") ? 5 : 0;
  if (pathname.startsWith("v1/", start)) start += 3;
  const segments: string[] = [];
  const len = pathname.length;
  while (start < len) {
    while (start < len && pathname.charCodeAt(start) === 47) start++;
    if (start >= len) break;
    const slash = pathname.indexOf("/", start);
    if (slash === -1) {
      segments.push(pathname.slice(start));
      break;
    }
    segments.push(pathname.slice(start, slash));
    start = slash + 1;
  }
  return segments;
}

/**
 * Per-request API route facts shared by `handle-api-requests` and the
 * dispatcher: parsed segments, public-route verdict and plugin match. Each was
 * computed independently in both places (up to three `isPublicRoute` scans and
 * two plugin lookups per request); now they are resolved once and memoised on
 * `locals`. The memo key includes the test-bypass flag because the dispatcher
 * may set it after the hook ran — a changed flag recomputes, never reuses.
 */
export interface ApiRouteContext {
  readonly pathname: string;
  readonly method: string;
  readonly testBypass: boolean;
  readonly segments: string[];
  readonly namespace: string | undefined;
  readonly isPublic: boolean;
  readonly pluginMatch: MatchedPluginRoute | undefined;
}

export function resolveApiRoute(
  locals: App.Locals,
  method: string,
  pathname: string,
): ApiRouteContext {
  const testBypass = locals.__testBypass === true;
  const upperMethod = normalizeHttpMethod(method);
  const cached = locals.__apiRoute;
  if (
    cached &&
    cached.pathname === pathname &&
    cached.method === upperMethod &&
    cached.testBypass === testBypass
  ) {
    return cached;
  }
  const segments = parseApiSegments(pathname);
  const route: ApiRouteContext = {
    pathname,
    method: upperMethod,
    testBypass,
    segments,
    namespace: segments[0],
    isPublic: isPublicRoute(pathname, testBypass, method),
    pluginMatch: pluginRouteRegistry.match(upperMethod, pathname),
  };
  locals.__apiRoute = route;
  return route;
}

/**
 * True when the dispatcher's fail-closed map covers this namespace. Unmapped
 * namespaces (e.g. the legacy `/api/local` alias) must keep failing closed in
 * the dispatcher, so the hook must not pre-authorize them.
 */
export function isMappedEndpointNamespace(namespace: string): boolean {
  return ENDPOINT_PERMISSIONS[namespace] !== undefined;
}

// 🚀 Pre-compiled Sets for O(1) auth-path and self-service action checks
const EXEMPT_AUTH_ACTIONS = new Set([
  "me",
  "login",
  "logout",
  "oidc-logout",
  "oidc-login",
  "oidc-callback",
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
// Extracted verbatim from the dispatcher so the hook and the route evaluate the
// REAL gate. The route re-exports it under its historical `_`-prefixed name.
export function checkEndpointPermission(
  user: any,
  roles: any[],
  method: string,
  namespace: string,
  segments: string[],
  sessionAmr?: string[],
  permMask?: bigint,
  /**
   * GraphQL multiplexes reads and writes on POST. When the caller has already
   * classified the operation (`isGraphqlReadOperation`), the gate can allow a
   * read query with a read capability instead of requiring write. Absent means
   * the method decides (GET/HEAD = read).
   */
  graphqlRead?: boolean,
): boolean {
  // Check if endpoint is an exempt auth/2FA/logout path
  const action = segments[1];
  const isExemptAuthPath =
    (namespace === "auth" &&
      ((!action && method === "GET") ||
        (action === "sso-providers" && (method === "GET" || method === "HEAD")) ||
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
    if (
      action !== undefined &&
      (EXEMPT_AUTH_ACTIONS.has(action) ||
        (action === "sso-providers" && (method === "GET" || method === "HEAD")))
    ) {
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
    if (!user) return false;
    // Compare as strings: `_id` is a branded `DatabaseId` on some adapters (Mongo
    // ObjectId, numeric ids) and the URL segment is always a string. A strict
    // `===` silently turns a legitimate self-read into a `user:read` denial.
    if (segments.length >= 2 && String(segments[1]) === String(user._id)) {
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
    return user !== null && hasPermissionWithRoles(user, "media:write", roles);
  }

  const mapping = ENDPOINT_PERMISSIONS[namespace];
  if (!mapping) {
    // Fail-closed: unmapped namespace
    return false;
  }

  // GraphQL runs reads and mutations on the same POST verb. A read query (or any
  // GET) needs only a read capability; only a mutation/subscription requires
  // write. Mapping the whole namespace to `collection:write` denied every
  // read-only role (editor/reviewer) and every website token scoped to
  // `graphql:read` on the documented POST endpoint.
  if (namespace === "graphql") {
    if (!user) return false;
    if (graphqlRead ?? (method === "GET" || method === "HEAD")) {
      if (permMask !== undefined && permMask !== 0n) {
        const readBits =
          getStaticPermissionBit("graphql:read") |
          getStaticPermissionBit("collections:read") |
          getStaticPermissionBit("collection:read") |
          getStaticPermissionBit("api:graphql");
        if (readBits !== 0n && hasPermissionBitmask(permMask, readBits)) return true;
      }
      return (
        hasPermissionWithRoles(user, "graphql:read", roles) ||
        hasPermissionWithRoles(user, "collections:read", roles) ||
        hasPermissionWithRoles(user, "collection:read", roles) ||
        hasPermissionWithRoles(user, "api:graphql", roles)
      );
    }
    return (
      hasPermissionWithRoles(user, "collections:write", roles) ||
      hasPermissionWithRoles(user, "collection:write", roles)
    );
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
