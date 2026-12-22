/**
 * @file src/hooks/handle-authorization.ts
 * @description
 * Hardened multi-tenant authorization with cache stampede protection and strict type-safe role matching.
 *
 * ### Features:
 * - Role/permission resolution with TTL caches
 * - Turbo auth context hand-off for GET fast-path
 * - Admin / first-user / site-starter gates
 * - Public-route allowlist short-circuit
 */

import { AuthGuardService } from "@src/services/security/auth-guard";
import { isAdmin, getRequestFlags, isPublicRoute, isTestBypassRequest } from "@utils/hook-utils";
import { SetupState } from "@utils/server/setup-check";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId } from "../content/types";
import {
  cacheService,
  USER_COUNT_CACHE_TTL_MS,
  USER_COUNT_CACHE_TTL_S,
  USER_PERM_CACHE_TTL_MS,
  USER_PERM_CACHE_TTL_S,
} from "@src/databases/cache/cache-service";
import { auth, dbAdapter } from "@src/databases/db";
import { error, redirect, type RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { AppError, getErrorMessage, handleApiError, raise } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { testWorkerContext } from "@utils/test-worker-context";
import { rememberTurboSessionSurface, setTurboAuthContext } from "./handle-turbo-get";
import { seedRoleTiers } from "@utils/rate-limit/role-tiers";
import { invalidateRoleBitsetsGlobally } from "@src/databases/auth/permission-bitmask";
import { getCallerRoles } from "@src/databases/auth/permissions";
import { hasInteractiveMfaAmr } from "@src/databases/auth/mfa-policy";
import { FastLRU } from "@utils/native-utils";
import { lazyModule } from "@utils/lazy-module";

const IS_BUN_TEST =
  typeof globalThis !== "undefined" &&
  !!(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.BUN_TEST;
// 🛡️ `IS_TEST_MODE` is imported from `hook-utils` — the single source of truth that
// production-gates the flag on `TEST_API_SECRET` / `ALLOW_TEST_MODE_IN_PROD`. This
// module previously re-derived it from `TEST_MODE`/`VITE_TEST_MODE` with no
// production guard, which made a stray `VITE_TEST_MODE=true` disable the whole
// `/api` authorization path (skip `checkEndpointPermission` + MFA) on a live server.

// Bounded capacity — per-tenant keys must never grow without bound in
// multi-tenant deployments (FastLRU evicts least-recently-used at capacity).
const MAX_CACHE_ENTRIES = 5000;

let multiTenantCached: boolean | null = null;
const userCountCache = new FastLRU<string, { count: number; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});
const rolesCache = new FastLRU<string, { data: Role[]; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});

const roleLookupCache = new WeakMap<Role[], Map<string, Role>>();

function getRoleLookupMap(roles: Role[]): Map<string, Role> {
  let map = roleLookupCache.get(roles);
  if (map) return map;
  map = new Map<string, Role>();
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i];
    if (r._id != null) map.set(String(r._id).toLowerCase(), r);
    if (r.name) map.set(r.name.toLowerCase(), r);
  }
  roleLookupCache.set(roles, map);
  return map;
}

/**
 * Match a user's role field against role records by EITHER id or name —
 * user.role may hold a role id ("role_admin") or a role name ("admin").
 */
function findMatchingRole(roles: Role[], targetRole: unknown): Role | undefined {
  if (!targetRole || roles.length === 0) return undefined;
  const targetStr = String(targetRole).toLowerCase();
  return getRoleLookupMap(roles).get(targetStr);
}

/**
 * Enforces per-role MFA requirement. If the user's assigned role requires MFA
 * and the user has not completed 2FA setup, gates access to protected resources.
 */
const REMOTE_AUTH_BOOTSTRAP_PATH_RE =
  /\/(signIn|verify2FA|signUp|forgotPW|resetPW|requestMagicLink|verifyPasskeyAuth|getPasskeyAuthOptions|prefetchFirstCollection)$/;

export function checkMfaRequirement(
  user: unknown,
  userRoleOrRoles: Role | readonly Role[] | undefined,
  pathname: string,
  isApi: boolean,
  sessionAmr?: string[],
): void {
  const mfaUser = user as { is2FAEnabled?: boolean; email?: string } | null | undefined;
  const roles: readonly Role[] = Array.isArray(userRoleOrRoles)
    ? (userRoleOrRoles as readonly Role[])
    : userRoleOrRoles
      ? ([userRoleOrRoles] as readonly Role[])
      : [];
  const userRole = roles.find((role) => role?.mfaRequired);
  if (!userRole) return;

  const isMfaExemptPath =
    pathname.startsWith("/user") ||
    pathname.startsWith("/api/auth/2fa") ||
    pathname === "/logout" ||
    pathname.startsWith("/api/auth/logout") ||
    pathname.startsWith("/api/auth/session") ||
    (pathname.startsWith("/_app/remote/") && REMOTE_AUTH_BOOTSTRAP_PATH_RE.test(pathname));

  if (isMfaExemptPath) return;

  if (!mfaUser?.is2FAEnabled) {
    logger.warn(
      `[Authz] MFA required for role "${userRole.name || userRole._id}". User ${mfaUser?.email} not enrolled.`,
    );
    if (isApi) {
      throw new AppError(
        "Multi-Factor Authentication enrollment is required for your role.",
        403,
        "MFA_REQUIRED",
      );
    }
    throw redirect(302, "/user?tab=security&mfa=required");
  }

  // 🛡️ ENFORCEMENT (CWE-288): role-mandated MFA requires an INTERACTIVE second
  // factor in this session. Enrollment alone, a password (`pwd`), a one-time
  // email link (`otp`), a federated login marker, or `trusted_device` is not
  // proof that a factor was performed for this session.
  if (!hasInteractiveMfaAmr(sessionAmr)) {
    const isHighPrivilegeOperation =
      pathname.startsWith("/api/system") ||
      pathname.startsWith("/api/user/roles") ||
      pathname.startsWith("/api/collections/delete") ||
      pathname.startsWith("/api/audit");

    if (sessionAmr?.includes("trusted_device") && isHighPrivilegeOperation) {
      logger.warn(
        `[Authz] Step-up MFA required for high-privilege path "${pathname}". Session AMR is trusted_device-only.`,
      );
      if (isApi) {
        throw new AppError(
          "Step-up Multi-Factor Authentication is required for this operation.",
          403,
          "STEP_UP_MFA_REQUIRED",
        );
      }
      throw redirect(302, "/user?tab=security&stepup=required");
    }

    logger.warn(
      `[Authz] MFA required for role "${userRole.name || userRole._id}". Session AMR lacks an interactive factor.`,
      { amr: sessionAmr ?? null, pathname },
    );
    if (isApi) {
      raise(403, "Multi-Factor Authentication is required for your role.", "MFA_REQUIRED");
    }
    throw redirect(302, "/user?tab=security&mfa=required");
  }
}

// Cache stampede mitigation: in-flight promise deduplication
const inflightUserCounts = new Map<string, Promise<number>>();
const inflightRoles = new Map<string, Promise<Role[]>>();

const getDefaultRoles = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/default-roles"),
);

function getCachedMultiTenant() {
  if (multiTenantCached === null) multiTenantCached = isMultiTenantEnabled();
  return multiTenantCached;
}

function getCacheKey(tenantId?: DatabaseId | null | string): string {
  const workerIndex = testWorkerContext.getStore() || "";
  const base = tenantId ? String(tenantId) : "global";
  return workerIndex ? `${workerIndex}:${base}` : base;
}

async function getCachedUserCount(
  tenantId?: DatabaseId | null,
  multiTenant?: boolean,
): Promise<number> {
  const now = Date.now();
  const key = getCacheKey(tenantId);

  const cached = userCountCache.get(key);
  if (!IS_BUN_TEST && cached && now - cached.timestamp < USER_COUNT_CACHE_TTL_MS)
    return cached.count;

  if (inflightUserCounts.has(key)) return inflightUserCounts.get(key)!;

  const workPromise = (async () => {
    try {
      const cachedDist = await cacheService.get<{
        count: number;
        timestamp: number;
      }>(`userCount:${key}`, tenantId ?? undefined);
      if (cachedDist && now - cachedDist.timestamp < USER_COUNT_CACHE_TTL_MS) {
        userCountCache.set(key, cachedDist);
        return cachedDist.count;
      }

      if (!auth) return -1;
      const filter = multiTenant && tenantId ? { tenantId: tenantId as DatabaseId } : {};
      const bypassOpts = !tenantId
        ? withSystemScope("auth-bootstrap")
        : { tenantId: tenantId as DatabaseId };
      if (typeof auth.getUserCount !== "function") return -1;
      const count = await auth.getUserCount(filter, bypassOpts);
      if (count < 0) return count;
      const cacheData = { count, timestamp: now };
      userCountCache.set(key, cacheData);
      await cacheService.set(
        `userCount:${key}`,
        cacheData,
        USER_COUNT_CACHE_TTL_S,
        tenantId ?? undefined,
      );
      void cacheService.set(
        `layout:userCount:${key}`,
        count,
        USER_COUNT_CACHE_TTL_S,
        tenantId ?? undefined,
      );
      return count;
    } catch (err) {
      logger.warn(`User count failed: ${getErrorMessage(err)}`);
      return -1;
    } finally {
      inflightUserCounts.delete(key);
    }
  })();
  inflightUserCounts.set(key, workPromise);
  return workPromise;
}

async function getCachedRoles(tenantId?: DatabaseId | null): Promise<Role[]> {
  const now = Date.now();
  const key = getCacheKey(tenantId);
  const cached = rolesCache.get(key);
  if (cached && now - cached.timestamp < USER_PERM_CACHE_TTL_MS) return cached.data;
  if (inflightRoles.has(key)) return inflightRoles.get(key)!;

  const workPromise = (async () => {
    try {
      // 🛡️ PROXY SHAPE GUARD: `auth` is a Proxy over __AUTH_INSTANCE__ — the
      // proxy object is ALWAYS truthy, even when the global instance is unset
      // (a page request racing the boot, or the auth service initializer
      // failing). `if (!auth)` can therefore never fire; a truthy proxy with a
      // missing method previously threw "getAllRoles is not a function" on the
      // roles path. Guard the method shape, mirroring getUserCount.
      //
      // Some boot paths (observed on the MariaDB harness, where the API work
      // runs off the main thread) never set `__AUTH_INSTANCE__` at all. The
      // adapter module is the same role source and IS present wherever queries
      // work, so fall back to it instead of fail-closing every non-admin request.
      const adapterRoles = (dbAdapter as { auth?: typeof auth } | null)?.auth;
      const roleSource =
        typeof auth?.getAllRoles === "function"
          ? auth
          : typeof adapterRoles?.getAllRoles === "function"
            ? adapterRoles
            : null;
      if (!roleSource) return [];
      const bypassOpts =
        !tenantId || tenantId === "global"
          ? withSystemScope("auth-bootstrap")
          : { tenantId: tenantId as DatabaseId };
      const data = await roleSource.getAllRoles(bypassOpts);
      if (!data?.length) return [];
      seedRoleTiers(data);
      const cacheData = { data, timestamp: now };
      rolesCache.set(key, cacheData);
      await cacheService.set(
        `roles:${key}`,
        cacheData,
        USER_PERM_CACHE_TTL_S,
        tenantId ?? undefined,
      );
      return data;
    } catch (err) {
      logger.error(`Roles fetch failed: ${getErrorMessage(err)}`);
      return [];
    } finally {
      inflightRoles.delete(key);
    }
  })();
  inflightRoles.set(key, workPromise);
  return workPromise;
}

const SESSION_RISK_EXEMPT = [
  "/api/user/sessions/reauth",
  "/api/auth/login",
  "/api/auth/logout",
  "/login",
];

function isSessionRiskExempt(pathname: string): boolean {
  for (let i = 0; i < SESSION_RISK_EXEMPT.length; i++) {
    if (pathname === SESSION_RISK_EXEMPT[i] || pathname.startsWith(`${SESSION_RISK_EXEMPT[i]}/`)) {
      return true;
    }
  }
  return false;
}

export const handleAuthorization: Handle = async ({ event, resolve }) => {
  const { url, locals } = event;
  const { user } = locals;
  const pathname = url.pathname;
  const isApi = pathname.startsWith("/api/");
  const isRemote = pathname.startsWith("/_app/remote/");
  const isApiLike = isApi || isRemote;

  // A live session presented by a different browser must sign in again before
  // it can mutate. Reads stay available so the sign-in page can load. The
  // reauth route is exempt so the password proof can adopt the new browser.
  const method = event.request.method;
  if (
    locals.sessionRisk === "step-up" &&
    method !== "GET" &&
    method !== "HEAD" &&
    method !== "OPTIONS" &&
    !isSessionRiskExempt(pathname)
  ) {
    if (pathname.startsWith("/api/")) {
      return handleApiError(
        new AppError(
          "Sign in again to continue. This session was presented by a different browser.",
          403,
          "SESSION_RISK_STEP_UP",
        ),
        event,
      );
    }
    throw redirect(302, "/login?reason=step-up");
  }

  if (locals.__testBypass) {
    locals.isAdmin = isAdmin(user) || user?.isAdmin === true;
    // API requests reach this branch from the terminal turbo test-bypass, which
    // skips the normal authorization path. Server-owned authority decisions
    // (`evaluateSystemAdmin`) resolve the caller's role ROW, so hydrate the
    // role catalog for API calls too; without it a tenantless admin's claim is
    // unresolvable and every create-user call fails closed.
    // `/api/testing` stays zero-cost: it never evaluates authority.
    if (pathname.startsWith("/api/")) {
      if (user && !pathname.startsWith("/api/testing")) {
        const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
        if (roles.length > 0) {
          event.locals.roles = roles;
          event.locals.callerRoles = getCallerRoles(user, roles);
        }
        // Hydrate the turbo-auth context with the loaded role policy. Without
        // this, the session primed at login keeps `mfaPolicyKnown: false` and
        // every warm read/write lane falls through to this pipeline forever.
        _populateTurboAuth(event, user, event.locals.roles || []);
      }
      return resolve(event);
    }
    if (user) {
      const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
      if (roles.length > 0) event.locals.roles = roles;
      else if (locals.__setupConfigExists !== false) {
        const { getDefaultRoles: getDefaultRolesMod } = await getDefaultRoles();
        event.locals.roles = getDefaultRolesMod();
      }
      const activeRoles = event.locals.roles || [];
      event.locals.callerRoles = getCallerRoles(user, activeRoles);
      const userRole = findMatchingRole(activeRoles, user.role);
      if (userRole?.isAdmin) {
        locals.isAdmin = true;
        user.isAdmin = true;
      }
    }
    return resolve(event);
  }

  if (locals.__turboAuth === true) {
    locals.isAdmin = isAdmin(user) || user?.isAdmin === true;
    // 🛡️ The turbo fast path skips full role hydration — but page loaders
    // (access-management, media, dashboard) read locals.roles to render
    // role/permission matrices. A warm turbo context populated during an early
    // request can carry EMPTY roles (e.g. right after a wizard reset), and the
    // 60s TTL would keep serving empty matrices. Hydrate on miss.
    if (!Array.isArray(locals.roles) || locals.roles.length === 0) {
      try {
        const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
        if (roles.length > 0) event.locals.roles = roles;
      } catch {
        /* keep existing locals.roles */
      }
    }
    if (user && !Array.isArray(event.locals.callerRoles)) {
      event.locals.callerRoles = getCallerRoles(user, event.locals.roles || []);
    }
    // 🛡️ The warm path used to return before the MFA gate ran, handing remote
    // functions full admin context for a role-mandated session that never
    // completed its second factor. Enforce the same rule here.
    if (user) {
      const callerRoles =
        Array.isArray(event.locals.callerRoles) && event.locals.callerRoles.length > 0
          ? event.locals.callerRoles
          : getCallerRoles(user, event.locals.roles || []);
      try {
        checkMfaRequirement(user, callerRoles, pathname, isApiLike, event.locals.sessionAmr);
      } catch (err) {
        if (isApiLike) return handleApiError(err, event);
        if (err instanceof AppError) throw error(err.status, err.message);
        throw err;
      }
    }
    return resolve(event);
  }

  const flags = getRequestFlags(locals);
  if (flags.isStatic) return resolve(event);

  const setupState = locals.__setupState || SetupState.COMPLETE;
  locals.__setupConfigExists = setupState !== SetupState.MISSING_CONFIG;

  if (setupState !== SetupState.COMPLETE) {
    locals.isAdmin = false;
    locals.hasManageUsersPermission = false;
    return await resolve(event);
  }

  if (isTestBypassRequest(event) && (pathname.startsWith("/api/testing") || isApi)) {
    locals.isAdmin = isAdmin(user);
    // The dispatcher still runs `_checkEndpointPermission` for non-testing API
    // calls in TEST_MODE. Empty `locals.roles` would fail-close every non-admin
    // request (a false 403 that also hides real RBAC regressions from E2E).
    // Hydrate roles from the 60 s L1 cache; `/api/testing` stays zero-cost.
    if (isApi && user && !pathname.startsWith("/api/testing")) {
      const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
      if (roles.length > 0) {
        locals.roles = roles;
        locals.callerRoles = getCallerRoles(user, roles);
      }
      // Hydrate the turbo-auth context with the loaded role policy. Without
      // this, the session primed at login keeps `mfaPolicyKnown: false` and
      // every warm read/write lane falls through to this pipeline forever.
      _populateTurboAuth(event, user, locals.roles || []);
    }
    return await resolve(event);
  }

  const isPublic = locals.__flags
    ? flags.isPublic
    : isPublicRoute(pathname, isTestBypassRequest(event), event.request.method);
  const multiTenant = getCachedMultiTenant();
  if (locals.isFirstUser === undefined) {
    locals.isFirstUser =
      (await getCachedUserCount(locals.tenantId as DatabaseId, multiTenant)) === 0;
  }

  if (isPublic) {
    // Logged-in users have no business on the auth screens — bounce them to /
    // (previously this redirect lived in the NON-public branch after isPublic
    // had already returned: dead code that would have 302-looped on "/").
    if (user && (pathname === "/login" || pathname === "/setup")) {
      logger.debug(`[Authz] Redirecting authenticated user away from ${pathname} to /`);
      throw redirect(302, "/");
    }

    // Remote-function transport is classified public so unauthenticated login /
    // setup transports work, but an authenticated role-mandated session must
    // still carry an interactive factor before invoking privileged remotes.
    if (isRemote && user) {
      try {
        if (!Array.isArray(locals.roles) || locals.roles.length === 0) {
          const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
          if (roles.length > 0) locals.roles = roles;
        }
        locals.callerRoles = getCallerRoles(user, locals.roles || []);
        checkMfaRequirement(user, locals.callerRoles, pathname, true, locals.sessionAmr);
      } catch (err) {
        return handleApiError(err, event);
      }
    }

    if (pathname === "/" && !locals.isFirstUser && !user) {
      const { isSiteStarterEnabled } = await import("@src/services/site/site-config.server");
      if (!isSiteStarterEnabled()) {
        logger.debug("[Authz] Redirecting unauthenticated user from / to /login");
        throw redirect(302, "/login");
      }
    }
    locals.isAdmin = false;
    locals.hasManageUsersPermission = false;
    return resolve(event);
  }

  if (user && (isAdmin(user) || user.isAdmin)) {
    locals.isAdmin = true;
    locals.hasAdminPermission = true;
    locals.hasManageUsersPermission = true;
    // Page loaders (media, dashboard, access-management) inspect locals.roles.
    // For API requests, skip the async role fetch on the hot write path — but
    // fetch the cached catalog when the caller's role row is missing, because
    // the role-mandated MFA gate needs it even for admins.
    let activeRoles: Role[];
    if (!isApi) {
      try {
        const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
        event.locals.roles = roles.length > 0 ? roles : event.locals.roles || [];
      } catch {
        event.locals.roles = event.locals.roles || [];
      }
      activeRoles = event.locals.roles || [];
    } else {
      activeRoles = (user as User & { roles?: Role[] }).roles || event.locals.roles || [];
      if (!findMatchingRole(activeRoles, user.role)) {
        try {
          const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
          if (roles.length > 0) activeRoles = roles;
        } catch {
          /* keep the known roles */
        }
      }
      event.locals.roles = activeRoles;
    }
    event.locals.callerRoles = getCallerRoles(user, activeRoles);
    try {
      checkMfaRequirement(
        user,
        event.locals.callerRoles,
        pathname,
        isApiLike,
        event.locals.sessionAmr,
      );
    } catch (err) {
      if (isApiLike) return handleApiError(err, event);
      if (err instanceof AppError) throw error(err.status, err.message);
      throw err;
    }
    _populateTurboAuth(event, user, activeRoles);
    return await resolve(event);
  }

  const roles = await getCachedRoles(event.locals.tenantId as DatabaseId);
  event.locals.roles = roles;

  if (
    roles.length === 0 &&
    !pathname.startsWith("/setup") &&
    !pathname.startsWith("/api/system") &&
    !pathname.startsWith("/api/setup")
  ) {
    if (event.locals.__setupConfigExists) {
      const { getDefaultRoles: getDefaultRolesMod } = await getDefaultRoles();
      event.locals.roles = getDefaultRolesMod();
    } else {
      if (isApi) throw new AppError("System not initialized", 503, "SYSTEM_NOT_INITIALIZED");
      throw redirect(302, "/setup");
    }
  }

  try {
    const activeRoles = event.locals.roles || [];
    if (user) {
      event.locals.callerRoles = getCallerRoles(user, activeRoles);
      const userRole = findMatchingRole(activeRoles, user.role);
      checkMfaRequirement(
        user,
        event.locals.callerRoles,
        pathname,
        isApiLike,
        event.locals.sessionAmr,
      );
      const isAdminUser = !!userRole?.isAdmin || isAdmin(user);
      user.isAdmin = isAdminUser;
      locals.isAdmin = isAdminUser;
      locals.hasAdminPermission = isAdminUser;
      locals.hasManageUsersPermission =
        isAdminUser ||
        AuthGuardService.checkPermissions(user, "manage", "user", undefined, activeRoles);
    } else {
      logger.debug(`[Authz] No user, path=${pathname}, redirecting to /login`);
      if (isApi) throw new AppError("Unauthorized", 401, "UNAUTHORIZED");
      throw redirect(302, "/login");
    }
    _populateTurboAuth(event, user!, activeRoles);
    return await resolve(event);
  } catch (err) {
    if (isApiLike) return handleApiError(err, event);
    if (err instanceof AppError) throw error(err.status, err.message);
    throw err;
  }
};

function _populateTurboAuth(event: RequestEvent, user: User, roles: Role[]): void {
  try {
    // handleAuthentication already resolved + validated the SAME cookie earlier
    // in this request's pipeline and stored the id on locals — prefer it over a
    // second cookie parse. The fallback keeps flows that reached here without
    // the session branch (e.g. API-key auth) byte-identical to the old behavior,
    // and passes the protocol-derived isSecure so all cookie readers share one
    // per-request parse slot.
    const resolvedSessionId = event.locals.session_id
      ? String(event.locals.session_id)
      : readSessionCookie(
          event.cookies,
          isSecureCookieContext(event.url.protocol, event.url.hostname),
        );
    const sessionId = resolvedSessionId || null;
    if (!sessionId) return;
    // Forward the 64-bit bitmask and the session's MFA context so turbo
    // consumers can enforce role-level MFA without re-running the pipeline.
    setTurboAuthContext(
      sessionId,
      user,
      roles,
      event.locals.tenantId || null,
      event.locals.permMask,
      // The epoch the mask was compiled at. Omitting it made setTurboAuthContext
      // default to the CURRENT version, i.e. it stamped a possibly stale mask as
      // fresh and defeated every isPermissionBitsetStale() guard on the fast lanes.
      event.locals.permRev,
      {
        amr: event.locals.sessionAmr,
        mfaVerifiedAt: event.locals.mfaVerifiedAt,
        // Only claim the MFA policy is known when the role catalog is actually
        // loaded; an empty list would silently skip role-mandated MFA.
        mfaPolicyKnown: roles.length > 0,
      },
      // Reuse the narrowed roles already derived for this request. Without it,
      // every warm read re-filters the tenant catalog inside setTurboAuthContext.
      event.locals.callerRoles,
    );
    rememberTurboSessionSurface(
      sessionId,
      event.locals.sessionBoundIp,
      event.locals.sessionBoundUserAgent,
    );
  } catch (error) {
    logger.debug("[handle-authorization] suppressed error", error);
  }
}

export async function invalidateUserCountCache(tenantId?: string | null): Promise<void> {
  const key = getCacheKey(tenantId);
  userCountCache.delete(key);
  cacheService.delete(`userCount:${key}`, tenantId ?? undefined).catch(() => {});
}
export async function invalidateRolesCache(tenantId?: string | null): Promise<void> {
  const key = getCacheKey(tenantId);
  const cached = rolesCache.get(key);
  if (cached?.data) {
    // One global epoch bump invalidates every cached grants view: the per-role bitset
    // cache this loop used to clear was removed with the legacy Uint32Array slice.
    invalidateRoleBitsetsGlobally();
  }
  rolesCache.delete(key);
  cacheService.delete(`roles:${key}`, tenantId ?? undefined).catch(() => {});
}
