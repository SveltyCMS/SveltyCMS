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
import {
  DASHBOARD_READ_PERMISSION,
  hasPermissionWithRoles,
  isMfaRequiredForUser,
  SYSTEM_DASHBOARD_PERMISSION,
} from "@src/databases/auth/permissions";
import {
  getPermissionBit,
  getStaticPermissionBit,
  hasPermissionBitmask,
  isDerivedWorkflowPermissionId,
  isPermissionBitsetStale,
  normalizePermMask,
} from "@src/databases/auth/permission-bitmask";
import {
  AUTHENTICATED_ENDPOINT_PERMISSION,
  resolvePermissionId,
} from "@src/databases/auth/permission-catalog";
import { isSessionRevoked } from "./revocation-epoch";
import type { Role, User } from "./types";
import { Trie } from "@utils/trie";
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

// ─── API Permissions (merged from api-permissions.ts) ──────────────────────

export const API_PERMISSIONS: Record<string, string[]> = {
  "api:config": ["admin"],
  "api:token": ["admin"],
  "api:permission": ["admin"],
  "api:settings": ["admin"],
  "api:system-preferences": ["*"],
  "api:system-settings": ["admin"],
  "api:config-sync": ["admin"],
  "api:export": ["admin"],
  "api:import": ["admin"],
  "api:export-data": ["admin"],
  "api:system": ["admin", "editor"],
  "api:system/health": ["*"],
  "api:system/prewarm-route": ["*"],
  "api:system/penalize-bounce": ["*"],
  "api:system/license-status": ["*"],
  "api:telemetry": ["admin", "developer", "editor"],
  "api:admin": ["admin"],
  "api:website-tokens": ["admin"],
  "api:api-keys": ["admin"],
  "api:auth": ["*"],
  "api:events": ["*"],
  "api:gdpr": ["*"],
  "api:user": ["admin", "editor"],
  "api:user/me": ["*"],
  "api:user/update-user-attributes": ["*"],
  "api:user/save-avatar": ["*"],
  "api:user/delete-avatar": ["*"],
  "api:user/verify-password": ["*"],
  "api:user/sessions": ["*"],
  "api:user/2fa": ["*"],
  "api:workflows": ["admin", "developer", "editor", "reviewer"],
  "api:collections": ["admin", "editor", "reviewer"],
  "api:media": ["admin", "editor", "reviewer"],
  "api:system-virtual-folder": ["admin", "editor", "reviewer", "guest"],
  "api:dashboard": ["admin", "developer", "editor", "reviewer"],
  "api:security": ["admin"],
  "api:search": ["admin", "editor"],
  "api:index": ["admin", "editor"],
  "api:metrics": ["admin"],
  "api:cache": ["admin"],
  "api:version-check": ["admin"],
  "api:content-structure": ["admin", "editor"],
  "api:content": ["admin", "editor"],
  "api:seo": ["admin", "editor"],
  "api:ai": ["admin", "editor"],
  "api:chat": ["admin", "editor"],
  "api:theme": ["admin", "editor"],
  "api:video": ["admin", "editor"],
  "api:graphql": ["admin", "editor"],
  "api:widgets": ["admin", "developer"],
  "api:marketplace": ["admin"],
  "api:testing": ["*"],
  "api:settings/public": ["*"],
  "api:send-mail": ["admin"],
  "api:get-tokens-provided": ["admin"],
};

interface CompiledApiPermission {
  readonly wildcard: boolean;
  readonly roles: readonly string[];
  hasSubroutes: boolean;
}

const PERMISSION_TRIE = new Trie<CompiledApiPermission>();
const TRIE_FALLBACK_OPTS = { fallback: true } as const;
const DIRECT_PERMISSIONS = new Map<string, CompiledApiPermission>();
const SUBROUTE_NAMESPACES = new Set<string>();
let hasDeepSubroutes = false;

for (const [endpoint, roles] of Object.entries(API_PERMISSIONS)) {
  const compiled: CompiledApiPermission = {
    wildcard: roles.includes("*"),
    roles,
    hasSubroutes: false,
  };
  const path = endpoint.replace(":", "/").split("/");
  PERMISSION_TRIE.insert(path, compiled);

  if (endpoint.startsWith("api:")) {
    const rel = endpoint.slice(4);
    DIRECT_PERMISSIONS.set(rel, compiled);
    const firstSlash = rel.indexOf("/");
    if (firstSlash !== -1) {
      SUBROUTE_NAMESPACES.add(rel.slice(0, firstSlash));
      if (rel.indexOf("/", firstSlash + 1) !== -1) {
        hasDeepSubroutes = true;
      }
    }
  }
}
for (const ns of SUBROUTE_NAMESPACES) {
  const parent = DIRECT_PERMISSIONS.get(ns);
  if (parent) parent.hasSubroutes = true;
}

function matchesCompiledPermission(
  entry: CompiledApiPermission | undefined | null,
  userRoles: string | string[],
): boolean {
  if (!entry) return false;
  if (entry.wildcard) return true;
  const roles = entry.roles;
  if (typeof userRoles === "string") {
    return roles.includes(userRoles);
  }
  for (let i = 0; i < userRoles.length; i++) {
    if (roles.includes(userRoles[i])) return true;
  }
  return false;
}

export function hasApiPermission(
  userRoles: string | string[],
  apiEndpoint: string,
  isAdmin = false,
): boolean {
  if (isAdmin) return true;

  if (typeof userRoles === "string") {
    if (userRoles === "admin") return true;
  } else if (Array.isArray(userRoles) && userRoles.includes("admin")) {
    return true;
  }

  const firstSlash = apiEndpoint.indexOf("/");
  if (firstSlash === -1) {
    return matchesCompiledPermission(DIRECT_PERMISSIONS.get(apiEndpoint), userRoles);
  }

  const ns = apiEndpoint.slice(0, firstSlash);
  const rootEntry = DIRECT_PERMISSIONS.get(ns);
  if (rootEntry !== undefined && !rootEntry.hasSubroutes) {
    return matchesCompiledPermission(rootEntry, userRoles);
  }
  if (rootEntry === undefined && !SUBROUTE_NAMESPACES.has(ns)) {
    return false;
  }

  if (!hasDeepSubroutes) {
    const secondSlash = apiEndpoint.indexOf("/", firstSlash + 1);
    const twoSeg = secondSlash === -1 ? apiEndpoint : apiEndpoint.slice(0, secondSlash);
    return matchesCompiledPermission(DIRECT_PERMISSIONS.get(twoSeg) ?? rootEntry, userRoles);
  }

  const path = ["api", ...apiEndpoint.split("/")];
  return matchesCompiledPermission(PERMISSION_TRIE.find(path, TRIE_FALLBACK_OPTS), userRoles);
}

// ─── Unified `can()` Decision Function (merged from can.ts) ─────────────────

export type PermissionScope = "any" | "own" | `section:${string}`;

export interface CanSubject {
  scope?: PermissionScope;
  ownerId?: string | null;
  sectionId?: string | null;
  tenantId?: string | null;
}

export interface CanActor {
  user?: User | null;
  roles?: Role[];
  permMask?: bigint | string | null;
  permRev?: number;
  sessionIssuedAt?: number;
  isAdmin?: boolean;
  tenantId?: string | null;
  grants?: readonly string[];
}

interface Grant {
  id: string;
  scope: PermissionScope;
}

const DEFAULT_ROLE_NAMES: Record<string, string> = {
  admin: "Administrator",
  developer: "Developer",
  editor: "Editor",
  author: "Author",
};

const OWN_SUFFIX = "!own";
const SECTION_PREFIX = "!section:";

function actorIdOf(actor: CanActor): string | null {
  const id = actor.user?._id;
  if (id === undefined || id === null || id === "") return null;
  return String(id);
}

function tenantIdOf(actor: CanActor): string | null {
  const tenant = actor.tenantId ?? actor.user?.tenantId;
  if (tenant === undefined || tenant === null || tenant === "") return null;
  return String(tenant);
}

function coerceMask(mask: CanActor["permMask"]): bigint | undefined {
  if (mask === undefined || mask === null) return undefined;
  if (typeof mask === "bigint") return normalizePermMask(mask);
  const trimmed = mask.trim();
  if (trimmed === "") return undefined;
  try {
    return normalizePermMask(BigInt(trimmed));
  } catch {
    return undefined;
  }
}

function parseGrant(raw: string): Grant | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let id = raw;
  let scope: PermissionScope = "any";

  if (id.endsWith(OWN_SUFFIX)) {
    id = id.slice(0, -OWN_SUFFIX.length);
    scope = "own";
  } else {
    const sectionAt = id.indexOf(SECTION_PREFIX);
    if (sectionAt > 0) {
      const sectionId = id.slice(sectionAt + SECTION_PREFIX.length);
      id = id.slice(0, sectionAt);
      scope = `section:${sectionId}`;
    }
  }

  if (id.length === 0) return null;
  return { id: resolvePermissionId(id), scope };
}

function roleMatchesUser(role: Role, user: User): boolean {
  if (role._id !== undefined && String(role._id) === String(user.role)) return true;
  const userRoleLower = (user.role || "").toLowerCase();
  if (!userRoleLower) return false;
  const defaultName = DEFAULT_ROLE_NAMES[userRoleLower];
  if (defaultName && role.name === defaultName) return true;
  return typeof role.name === "string" && role.name.toLowerCase() === userRoleLower;
}

export function resolveGrants(actor: CanActor | null | undefined): Grant[] | null {
  if (!actor) return [];
  if (actor.grants !== undefined) {
    const parsed: Grant[] = [];
    for (const raw of actor.grants) {
      const grant = parseGrant(raw);
      if (grant) parsed.push(grant);
    }
    return parsed;
  }

  const user = actor.user;
  if (!user) return [];

  const out: Grant[] = [];
  const push = (raw: string | undefined | null): void => {
    if (!raw) return;
    const grant = parseGrant(raw);
    if (grant) out.push(grant);
  };

  if (Array.isArray(user.permissions)) {
    for (const raw of user.permissions) push(String(raw));
  }

  for (const role of actor.roles ?? []) {
    if (!role || !roleMatchesUser(role, user)) continue;
    if (role.isAdmin) return null;
    for (const raw of role.permissions ?? []) push(String(raw));
  }

  return out;
}

function candidateIds(canonicalId: string): string[] {
  const candidates = [canonicalId];
  if (isDerivedWorkflowPermissionId(canonicalId)) {
    const [, workflowId] = canonicalId.split(":");
    candidates.push(`workflow:${workflowId}:*`);
  }
  return candidates;
}

function grantSatisfies(
  grant: Grant,
  candidates: string[],
  scope: PermissionScope,
  actorId: string | null,
  subject: CanSubject,
): boolean {
  if (!candidates.includes(grant.id)) return false;
  if (grant.scope === "any") return true;
  if (scope === "any") return false;

  if (grant.scope === "own") {
    if (scope !== "own" || actorId === null || subject.ownerId === null) return false;
    if (subject.ownerId === undefined) return false;
    return String(subject.ownerId) === actorId;
  }

  if (scope === "own") return false;

  const grantedSection = grant.scope.slice("section:".length);
  const requestedSection = scope.startsWith("section:")
    ? scope.slice("section:".length)
    : subject.sectionId;
  if (!requestedSection) return false;
  return grantedSection === "*" || grantedSection === String(requestedSection);
}

function scopeCovers(grantScope: PermissionScope, requested: PermissionScope): boolean {
  if (grantScope === "any") return true;
  if (grantScope === "own") return requested === "own";
  if (!requested.startsWith("section:")) return false;
  const granted = grantScope.slice("section:".length);
  return granted === "*" || granted === requested.slice("section:".length);
}

export function holdsScopedGrant(
  actor: CanActor | null | undefined,
  permissionId: string,
  scope: PermissionScope = "own",
): boolean {
  if (!actor || !permissionId) return false;
  const grants = resolveGrants(actor);
  if (grants === null) return true;
  const candidates = candidateIds(resolvePermissionId(permissionId));
  return grants.some((grant) => candidates.includes(grant.id) && scopeCovers(grant.scope, scope));
}

export function can(
  actor: CanActor | null | undefined,
  permissionId: string,
  subject?: CanSubject,
): boolean {
  if (!actor || typeof permissionId !== "string" || permissionId.length === 0) return false;

  const scope: PermissionScope = subject?.scope ?? "any";

  const actorTenant = tenantIdOf(actor);
  if (subject?.tenantId && actorTenant && String(subject.tenantId) !== actorTenant) {
    return false;
  }

  if (actor.isAdmin === true || isAdmin(actor.user as Parameters<typeof isAdmin>[0])) {
    return true;
  }

  const actorId = actorIdOf(actor);

  if (actor.sessionIssuedAt !== undefined) {
    if (isSessionRevoked(actor.sessionIssuedAt, actorId ?? undefined, actorTenant)) {
      return false;
    }
  }

  const canonicalId = resolvePermissionId(permissionId);
  const mask = coerceMask(actor.permMask);

  if (scope === "any" && mask !== undefined && mask !== 0n) {
    const maskFresh = !isPermissionBitsetStale(actor.permRev);
    const bit = getPermissionBit(canonicalId);
    if (maskFresh && bit !== 0n) {
      return hasPermissionBitmask(mask, bit);
    }
  }

  const grants = resolveGrants(actor);
  if (grants === null) return true;
  if (grants.length === 0) return false;

  const candidates = candidateIds(canonicalId);
  return grants.some((grant) => grantSatisfies(grant, candidates, scope, actorId, subject ?? {}));
}

export interface CanLocals {
  user?: User | null;
  roles?: Role[];
  permMask?: bigint | string | null;
  permRev?: number;
  isAdmin?: boolean;
  tenantId?: string | null;
  sessionIssuedAt?: number;
}

export function actorFromLocals(locals: CanLocals | null | undefined): CanActor {
  if (!locals) return {};
  return {
    user: locals.user ?? null,
    roles: locals.roles ?? [],
    permMask: locals.permMask,
    permRev: locals.permRev,
    isAdmin: locals.isAdmin,
    tenantId: locals.tenantId,
    sessionIssuedAt: locals.sessionIssuedAt,
  };
}
