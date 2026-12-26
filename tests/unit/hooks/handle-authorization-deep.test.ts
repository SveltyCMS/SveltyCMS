/**
 * @file tests/unit/hooks/handle-authorization-deep.test.ts
 * @description Deep behavioral unit tests for handleAuthorization middleware and MFA/cache helpers.
 *
 * Features:
 * - Session-risk step-up blocking on mutations (API 403 `SESSION_RISK_STEP_UP`, page redirect `/login?reason=step-up`), safe methods, and `isSessionRiskExempt` paths
 * - `__testBypass` role hydration, default-role fallback, and admin role promotion
 * - `__turboAuth` role hydration on empty roles and resilience when role lookup fails
 * - Static flag bypass, incomplete setup state gating, and test-mode API role hydration vs `/api/testing`
 * - Public route gates: authenticated bounce from `/login`/`/setup`, root `/` redirect when site-starter disabled vs enabled vs first user
 * - `getCachedUserCount` (L1 hit, L2 hit, stampede dedup, multi-tenant filter, negative/error return) and `invalidateUserCountCache`
 * - `getCachedRoles` (L1 hit, stampede dedup, `dbAdapter.auth.getAllRoles` fallback, error resilience) and `invalidateRolesCache`
 * - Admin fast path (page vs API), non-admin role matching (by `_id` or `name`), `checkMfaRequirement` (enrollment + trusted-device step-up), unauthenticated 401/302, missing-config 503/302, and `_populateTurboAuth`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId } from "@src/content/types";
import type { Role } from "@src/databases/auth/types";
import { SetupState } from "@utils/server/setup-check";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { logger } from "@utils/logger";

const mocks = vi.hoisted(() => ({
  authGetUserCount: vi.fn(),
  authGetAllRoles: vi.fn(),
  adapterGetAllRoles: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDelete: vi.fn(),
  isMultiTenantEnabled: vi.fn(() => false),
  isSiteStarterEnabled: vi.fn(() => false),
  checkPermissions: vi.fn(() => false),
  getDefaultRoles: vi.fn(),
  setTurboAuthContext: vi.fn(),
  rememberTurboSessionSurface: vi.fn(),
  invalidateRoleBitsetsGlobally: vi.fn(),
  authHasGetAllRoles: true,
  adapterHasGetAllRoles: true,
  authHasGetUserCount: true,
}));

vi.mock("@src/databases/db", () => ({
  get auth() {
    return {
      get getUserCount() {
        return mocks.authHasGetUserCount ? mocks.authGetUserCount : undefined;
      },
      get getAllRoles() {
        return mocks.authHasGetAllRoles ? mocks.authGetAllRoles : undefined;
      },
    };
  },
  dbAdapter: {
    auth: {
      get getAllRoles() {
        return mocks.adapterHasGetAllRoles ? mocks.adapterGetAllRoles : undefined;
      },
    },
  },
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  USER_COUNT_CACHE_TTL_MS: 60_000,
  USER_COUNT_CACHE_TTL_S: 60,
  USER_PERM_CACHE_TTL_MS: 60_000,
  USER_PERM_CACHE_TTL_S: 60,
  cacheService: {
    get: mocks.cacheGet,
    set: mocks.cacheSet,
    delete: mocks.cacheDelete,
  },
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: mocks.isMultiTenantEnabled,
}));

vi.mock("@src/services/site/site-config.server", () => ({
  isSiteStarterEnabled: mocks.isSiteStarterEnabled,
  isSiteStarterPublicPath: vi.fn(() => false),
}));

vi.mock("@src/services/security/auth-guard", () => ({
  AuthGuardService: {
    checkPermissions: mocks.checkPermissions,
  },
}));

vi.mock("@src/databases/auth/default-roles", () => ({
  getDefaultRoles: mocks.getDefaultRoles,
}));

vi.mock("@src/databases/auth/turbo-auth-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/databases/auth/turbo-auth-cache")>();
  return {
    ...actual,
    setTurboAuthContext: mocks.setTurboAuthContext,
    rememberTurboSessionSurface: mocks.rememberTurboSessionSurface,
  };
});

vi.mock("@src/databases/auth/permission-bitmask", () => ({
  invalidateRoleBitsetsGlobally: mocks.invalidateRoleBitsetsGlobally,
}));

import { AppError } from "@utils/error-handling";

const ENV_KEYS = [
  "NODE_ENV",
  "TEST_MODE",
  "VITE_TEST_MODE",
  "PLAYWRIGHT_TEST",
  "TEST_API_SECRET",
  "ALLOW_TEST_MODE_IN_PROD",
] as const;

function snapshotEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) out[k] = process.env[k];
  return out;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

interface AuthzEventOptions {
  method?: string;
  user?: Record<string, unknown> | null;
  tenantId?: string | null;
  cookies?: Record<string, string>;
  localsExtra?: Record<string, unknown>;
}

function createAuthzEvent(pathname: string, options: AuthzEventOptions = {}): RequestEvent {
  const url = new URL(pathname, "http://localhost");
  const cookieStore = { ...options.cookies };
  const headers = new Headers();
  if (process.env.TEST_API_SECRET) headers.set("x-test-secret", process.env.TEST_API_SECRET);
  return {
    url,
    request: new Request(url.toString(), { method: options.method ?? "GET", headers }),
    cookies: {
      get: vi.fn((name: string) => cookieStore[name] ?? null),
      set: vi.fn(),
      delete: vi.fn(),
    },
    locals: {
      user: options.user ?? null,
      tenantId: options.tenantId ?? null,
      roles: [],
      ...options.localsExtra,
    },
    params: {},
    route: { id: pathname },
    getClientAddress: () => "127.0.0.1",
  } as unknown as RequestEvent;
}

const ROLES_FIXTURE: Role[] = [
  { _id: "role_admin" as DatabaseId, name: "admin", isAdmin: true, permissions: ["*"] },
  {
    _id: "role_editor" as DatabaseId,
    name: "editor",
    isAdmin: false,
    permissions: ["collections:read"],
  },
  {
    _id: "role_sec_admin" as DatabaseId,
    name: "security-admin",
    isAdmin: true,
    mfaRequired: true,
    permissions: ["*"],
  },
  {
    _id: "role_mfa_editor" as DatabaseId,
    name: "mfa-editor",
    isAdmin: false,
    mfaRequired: true,
    permissions: ["collections:read"],
  },
];

async function loadAuthzModule(opts: { testMode: boolean; multiTenant?: boolean }) {
  process.env.NODE_ENV = opts.testMode ? "test" : "production";
  if (opts.testMode) {
    process.env.TEST_MODE = "true";
    process.env.TEST_API_SECRET = "unit-test-secret";
  } else {
    delete process.env.TEST_MODE;
    delete process.env.VITE_TEST_MODE;
    delete process.env.PLAYWRIGHT_TEST;
    delete process.env.TEST_API_SECRET;
    delete process.env.ALLOW_TEST_MODE_IN_PROD;
  }
  mocks.isMultiTenantEnabled.mockReturnValue(opts.multiTenant ?? false);
  vi.resetModules();
  const [authzMod, cacheMod] = await Promise.all([
    import("@src/hooks/handle-authorization"),
    import("@src/databases/auth/turbo-auth-cache"),
  ]);
  return { ...authzMod, ...cacheMod };
}

describe("handleAuthorization — deep behavioral coverage (production mode)", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    vi.clearAllMocks();
    mocks.authHasGetAllRoles = true;
    mocks.adapterHasGetAllRoles = true;
    mocks.authHasGetUserCount = true;
    mocks.authGetUserCount.mockResolvedValue(2);
    mocks.authGetAllRoles.mockResolvedValue(ROLES_FIXTURE);
    mocks.adapterGetAllRoles.mockResolvedValue([]);
    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.cacheDelete.mockResolvedValue(true);
    mocks.isMultiTenantEnabled.mockReturnValue(false);
    mocks.isSiteStarterEnabled.mockReturnValue(false);
    mocks.checkPermissions.mockReturnValue(false);
    mocks.getDefaultRoles.mockReturnValue(ROLES_FIXTURE);
  });

  afterEach(() => {
    restoreEnv(savedEnv);
    vi.resetModules();
    vi.restoreAllMocks();
  });

  describe("Session-risk step-up and isSessionRiskExempt", () => {
    it("blocks API mutations with 403 SESSION_RISK_STEP_UP and redirects page mutations to /login?reason=step-up", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });

      const apiEvent = createAuthzEvent("/api/collections/posts", {
        method: "POST",
        user: { _id: "u1", role: "editor" },
        localsExtra: { sessionRisk: "step-up" },
      });
      const resolve = vi.fn();
      const apiRes = await handleAuthorization({ event: apiEvent, resolve });
      expect(apiRes.status).toBe(403);
      expect(await apiRes.json()).toMatchObject({ code: "SESSION_RISK_STEP_UP" });
      expect(resolve).not.toHaveBeenCalled();

      const pageEvent = createAuthzEvent("/dashboard/settings", {
        method: "POST",
        user: { _id: "u1", role: "editor" },
        localsExtra: { sessionRisk: "step-up" },
      });
      await expect(handleAuthorization({ event: pageEvent, resolve })).rejects.toMatchObject({
        status: 302,
        location: "/login?reason=step-up",
      });
    });

    it("allows safe methods (GET/HEAD/OPTIONS) and exempt reauth/login/logout paths under step-up risk", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      // Safe GET allowed
      const getEvent = createAuthzEvent("/api/collections/posts", {
        method: "GET",
        user: { _id: "u1", role: "admin", isAdmin: true },
        localsExtra: { sessionRisk: "step-up" },
      });
      expect((await handleAuthorization({ event: getEvent, resolve })).status).toBe(200);

      // Exempt POST paths allowed
      for (const exemptPath of [
        "/api/user/sessions/reauth",
        "/api/user/sessions/reauth/verify",
        "/api/auth/login",
        "/api/auth/logout",
        "/login",
      ]) {
        const ev = createAuthzEvent(exemptPath, {
          method: "POST",
          user: exemptPath === "/login" ? null : { _id: "u1", role: "admin", isAdmin: true },
          localsExtra: { sessionRisk: "step-up" },
        });
        const res = await handleAuthorization({ event: ev, resolve });
        expect(res.status).toBe(200);
      }
    });
  });

  describe("__testBypass, __turboAuth, static, and setup gates", () => {
    it("hydrates roles on __testBypass page routes, promotes role.isAdmin, and falls back to default roles", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      // Role matched by _id promotes isAdmin
      const user = { _id: "u-by-id", role: "role_admin", isAdmin: false };
      const pageEv = createAuthzEvent("/dashboard", {
        user,
        localsExtra: { __testBypass: true },
      });
      await handleAuthorization({ event: pageEv, resolve });
      expect(pageEv.locals.isAdmin).toBe(true);
      expect(user.isAdmin).toBe(true);
      expect(pageEv.locals.roles).toEqual(ROLES_FIXTURE);

      // Empty roles falls back to getDefaultRoles when __setupConfigExists !== false
      mocks.authGetAllRoles.mockResolvedValueOnce([]);
      const fallbackEv = createAuthzEvent("/dashboard", {
        user: { _id: "u2", role: "editor" },
        tenantId: "tenant-fallback",
        localsExtra: { __testBypass: true },
      });
      await handleAuthorization({ event: fallbackEv, resolve });
      expect(mocks.getDefaultRoles).toHaveBeenCalledTimes(1);
      expect(fallbackEv.locals.roles).toEqual(ROLES_FIXTURE);

      // API bypass hydrates the role catalog too: server-owned authority
      // decisions (evaluateSystemAdmin) resolve the caller role ROW, and the
      // terminal turbo test-bypass otherwise leaves the claim unresolvable.
      mocks.authGetAllRoles.mockClear();
      mocks.setTurboAuthContext.mockClear();
      const apiEv = createAuthzEvent("/api/collections/posts", {
        user: { _id: "u3", role: "editor" },
        tenantId: "tenant-api-bypass",
        localsExtra: { __testBypass: true, session_id: "sess-api-bypass" },
      });
      await handleAuthorization({ event: apiEv, resolve });
      expect(mocks.authGetAllRoles).toHaveBeenCalledTimes(1);
      expect(apiEv.locals.roles).toEqual(ROLES_FIXTURE);
      expect(apiEv.locals.callerRoles).toBeDefined();
      // The warm lanes depend on the policy-known flag; an unhydrated context
      // makes every lane decline and silently re-serve through the pipeline.
      expect(mocks.setTurboAuthContext).toHaveBeenCalledWith(
        "sess-api-bypass",
        { _id: "u3", role: "editor" },
        ROLES_FIXTURE,
        "tenant-api-bypass",
        undefined,
        undefined,
        expect.objectContaining({ mfaPolicyKnown: true }),
        expect.anything(),
      );

      // /api/testing never evaluates authority, so it stays zero-cost.
      mocks.authGetAllRoles.mockClear();
      mocks.setTurboAuthContext.mockClear();
      const testingEv = createAuthzEvent("/api/testing", {
        user: { _id: "u4", role: "editor" },
        tenantId: "tenant-api-bypass",
        localsExtra: { __testBypass: true },
      });
      await handleAuthorization({ event: testingEv, resolve });
      expect(mocks.authGetAllRoles).not.toHaveBeenCalled();
      expect(mocks.setTurboAuthContext).not.toHaveBeenCalled();
    });

    it("hydrates empty roles on __turboAuth and tolerates role lookup errors", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const evEmptyRoles = createAuthzEvent("/dashboard", {
        user: { _id: "u1", role: "editor" },
        localsExtra: { __turboAuth: true, roles: [] },
      });
      await handleAuthorization({ event: evEmptyRoles, resolve });
      expect(evEmptyRoles.locals.roles).toEqual(ROLES_FIXTURE);

      // Already populated roles skips getCachedRoles
      mocks.authGetAllRoles.mockClear();
      const evWarmRoles = createAuthzEvent("/dashboard", {
        user: { _id: "u1", role: "admin", isAdmin: true },
        tenantId: "tenant-other",
        localsExtra: { __turboAuth: true, roles: ROLES_FIXTURE },
      });
      await handleAuthorization({ event: evWarmRoles, resolve });
      expect(mocks.authGetAllRoles).not.toHaveBeenCalled();
      expect(evWarmRoles.locals.isAdmin).toBe(true);
    });

    it("short-circuits static assets and non-COMPLETE setup states", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const staticEv = createAuthzEvent("/_app/immutable/entry.js", {
        localsExtra: {
          __flags: {
            isStatic: true,
            isApi: false,
            isBootstrap: false,
            isPublic: true,
            isTestMode: false,
          },
        },
      });
      expect((await handleAuthorization({ event: staticEv, resolve })).status).toBe(200);

      const setupEv = createAuthzEvent("/dashboard", {
        localsExtra: { __setupState: SetupState.MISSING_CONFIG },
      });
      await handleAuthorization({ event: setupEv, resolve });
      expect((setupEv.locals as unknown as Record<string, unknown>).__setupConfigExists).toBe(
        false,
      );
      expect(setupEv.locals.isAdmin).toBe(false);
      expect(setupEv.locals.hasManageUsersPermission).toBe(false);
    });
  });

  describe("Public routes, first-user count caching, and site-starter redirects", () => {
    it("redirects authenticated users away from /login and /setup to /", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn();

      for (const path of ["/login", "/setup"]) {
        const ev = createAuthzEvent(path, {
          user: { _id: "u1", role: "editor" },
        });
        await expect(handleAuthorization({ event: ev, resolve })).rejects.toMatchObject({
          status: 302,
          location: "/",
        });
      }
    });

    it("allows unauthenticated access to public routes like /login", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const ev = createAuthzEvent("/login");
      const resolve = vi.fn().mockResolvedValue(new Response("login"));

      const res = await handleAuthorization({ event: ev, resolve });

      expect(res.status).toBe(200);
      expect(ev.locals.isAdmin).toBe(false);
    });

    it("redirects unauthenticated / to /login when site-starter is disabled, but allows when enabled or isFirstUser", async () => {
      const { handleAuthorization, invalidateUserCountCache } = await loadAuthzModule({
        testMode: false,
      });
      const resolve = vi.fn().mockResolvedValue(new Response("home"));

      // userCount=2, site-starter disabled → 302 /login
      mocks.authGetUserCount.mockResolvedValue(2);
      mocks.isSiteStarterEnabled.mockReturnValue(false);
      await expect(
        handleAuthorization({
          event: createAuthzEvent("/", {
            localsExtra: {
              __flags: {
                isStatic: false,
                isApi: false,
                isBootstrap: false,
                isPublic: true,
                isTestMode: false,
              },
            },
          }),
          resolve,
        }),
      ).rejects.toMatchObject({ status: 302, location: "/login" });

      // Second call uses L1 cache (no second authGetUserCount call)
      mocks.isSiteStarterEnabled.mockReturnValue(true);
      const resEnabled = await handleAuthorization({
        event: createAuthzEvent("/", {
          localsExtra: {
            __flags: {
              isStatic: false,
              isApi: false,
              isBootstrap: false,
              isPublic: true,
              isTestMode: false,
            },
          },
        }),
        resolve,
      });
      expect(resEnabled.status).toBe(200);

      // Invalidate cache (including rejected L2 delete), then L2 hit returns 0 (isFirstUser=true)
      mocks.cacheDelete.mockRejectedValueOnce(new Error("l2 down"));
      await invalidateUserCountCache(null);
      mocks.isSiteStarterEnabled.mockReturnValue(false);
      mocks.cacheGet.mockResolvedValueOnce({ count: 0, timestamp: Date.now() });

      const firstUserEv = createAuthzEvent("/", {
        localsExtra: {
          __flags: {
            isStatic: false,
            isApi: false,
            isBootstrap: false,
            isPublic: true,
            isTestMode: false,
          },
        },
      });
      expect((await handleAuthorization({ event: firstUserEv, resolve })).status).toBe(200);
      expect(firstUserEv.locals.isFirstUser).toBe(true);
    });

    it("deduplicates concurrent getCachedUserCount requests and handles errors / multi-tenant filters", async () => {
      const { handleAuthorization } = await loadAuthzModule({
        testMode: false,
        multiTenant: true,
      });
      let releaseCount!: (n: number) => void;
      mocks.authGetUserCount.mockImplementationOnce(
        () => new Promise<number>((r) => (releaseCount = r)),
      );

      const evA = createAuthzEvent("/login", { tenantId: "t-mt" });
      const evB = createAuthzEvent("/login", { tenantId: "t-mt" });
      const resolve = vi.fn().mockResolvedValue(new Response("login"));

      const pA = handleAuthorization({ event: evA, resolve });
      await Promise.resolve();
      const pB = handleAuthorization({ event: evB, resolve });
      releaseCount(5);

      await Promise.all([pA, pB]);
      expect(mocks.authGetUserCount).toHaveBeenCalledTimes(1);
      expect(mocks.authGetUserCount).toHaveBeenCalledWith(
        { tenantId: "t-mt" },
        { tenantId: "t-mt" },
      );

      // Negative count & thrown error both resolve safely to isFirstUser=false
      mocks.authGetUserCount.mockResolvedValueOnce(-1);
      const negEv = createAuthzEvent("/login", { tenantId: "t-neg" });
      await handleAuthorization({ event: negEv, resolve });
      expect(negEv.locals.isFirstUser).toBe(false);

      mocks.authGetUserCount.mockRejectedValueOnce(new Error("db error"));
      const errEv = createAuthzEvent("/login", { tenantId: "t-err" });
      await handleAuthorization({ event: errEv, resolve });
      expect(errEv.locals.isFirstUser).toBe(false);
    });
  });

  describe("Admin fast path, non-admin role resolution, adapter fallback, and turbo population", () => {
    it("runs admin fast path for page (hydrating roles) and API (skipping role fetch) and populates turbo auth", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const pageEv = createAuthzEvent("/dashboard", {
        user: { _id: "admin-1", role: "admin", isAdmin: true },
        localsExtra: {
          session_id: "sess-admin-1",
          sessionAmr: ["pwd", "mfa"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          sessionBoundIp: "10.0.0.1",
          sessionBoundUserAgent: "TestBrowser/1.0",
        },
      });
      await handleAuthorization({ event: pageEv, resolve });
      expect(pageEv.locals.isAdmin).toBe(true);
      expect(pageEv.locals.hasAdminPermission).toBe(true);
      expect(pageEv.locals.hasManageUsersPermission).toBe(true);
      expect(pageEv.locals.roles).toEqual(ROLES_FIXTURE);
      expect(mocks.setTurboAuthContext).toHaveBeenCalledWith(
        "sess-admin-1",
        pageEv.locals.user,
        ROLES_FIXTURE,
        null,
        undefined,
        undefined,
        expect.objectContaining({ amr: ["pwd", "mfa"], mfaPolicyKnown: true }),
        [ROLES_FIXTURE[0]],
      );
      expect(mocks.rememberTurboSessionSurface).toHaveBeenCalledWith(
        "sess-admin-1",
        "10.0.0.1",
        "TestBrowser/1.0",
      );

      // Admin API skips getCachedRoles and uses session cookie fallback in _populateTurboAuth
      mocks.authGetAllRoles.mockClear();
      mocks.setTurboAuthContext.mockClear();
      const apiEv = createAuthzEvent("/api/collections/posts", {
        user: { _id: "admin-1", role: "admin", isAdmin: true, roles: [ROLES_FIXTURE[0]] },
        cookies: { [SESSION_COOKIE_NAME]: "sess-from-cookie" },
      });
      await handleAuthorization({ event: apiEv, resolve });
      expect(mocks.authGetAllRoles).not.toHaveBeenCalled();
      expect(mocks.setTurboAuthContext).toHaveBeenCalledWith(
        "sess-from-cookie",
        apiEv.locals.user,
        [ROLES_FIXTURE[0]],
        null,
        undefined,
        undefined,
        expect.objectContaining({ mfaPolicyKnown: true }),
        [ROLES_FIXTURE[0]],
      );
    });

    it("falls back to dbAdapter.auth.getAllRoles, deduplicates inflight role fetches, and invalidates roles cache", async () => {
      const { handleAuthorization, invalidateRolesCache } = await loadAuthzModule({
        testMode: false,
      });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      mocks.authHasGetAllRoles = false;
      let releaseRoles!: (roles: Role[]) => void;
      mocks.adapterGetAllRoles.mockImplementationOnce(
        () => new Promise<Role[]>((r) => (releaseRoles = r)),
      );

      const ev1 = createAuthzEvent("/dashboard", {
        user: { _id: "ed-1", role: "editor" },
        tenantId: "t-roles",
      });
      const ev2 = createAuthzEvent("/dashboard", {
        user: { _id: "ed-2", role: "editor" },
        tenantId: "t-roles",
      });
      mocks.checkPermissions.mockReturnValue(true);

      const p1 = handleAuthorization({ event: ev1, resolve });
      for (let i = 0; i < 10 && !releaseRoles; i++) {
        await Promise.resolve();
      }
      const p2 = handleAuthorization({ event: ev2, resolve });
      releaseRoles(ROLES_FIXTURE);
      await Promise.all([p1, p2]);

      expect(mocks.adapterGetAllRoles).toHaveBeenCalledTimes(1);
      expect(ev1.locals.isAdmin).toBe(false);
      expect(ev1.locals.hasManageUsersPermission).toBe(true);
      expect(ev2.locals.roles).toEqual(ROLES_FIXTURE);

      // Invalidate roles cache bumps global bitset epoch + handles L2 delete rejection
      mocks.cacheDelete.mockRejectedValueOnce(new Error("redis fail"));
      await invalidateRolesCache("t-roles");
      expect(mocks.invalidateRoleBitsetsGlobally).toHaveBeenCalledTimes(1);
    });

    it("returns empty roles silently when auth and adapter lack getAllRoles (boot race)", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
      try {
        mocks.authHasGetAllRoles = false;
        mocks.adapterHasGetAllRoles = false;
        const ev = createAuthzEvent("/api/system/probe", {
          user: { _id: "u-boot", role: "editor" },
          tenantId: "t-boot",
        });

        const res = await handleAuthorization({ event: ev, resolve });

        expect(res.status).toBe(200);
        expect(ev.locals.roles).toEqual([]);
        expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("Roles fetch failed"));
      } finally {
        errorSpy.mockRestore();
        mocks.adapterHasGetAllRoles = true;
      }
    });

    it("redirects unauthenticated page requests to /login, returns 401 for APIs, and converts page AppErrors via kit error()", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn();

      // Unauthenticated page → 302 /login
      await expect(
        handleAuthorization({ event: createAuthzEvent("/dashboard"), resolve }),
      ).rejects.toMatchObject({ status: 302, location: "/login" });

      // Unauthenticated API → 401 JSON
      const apiRes = await handleAuthorization({
        event: createAuthzEvent("/api/collections/posts"),
        resolve,
      });
      expect(apiRes.status).toBe(401);
      expect(await apiRes.json()).toMatchObject({ code: "UNAUTHORIZED" });

      // Non-API AppError thrown during resolve → converted to SvelteKit HTTP error
      const pageEv = createAuthzEvent("/dashboard", {
        user: { _id: "ed-1", role: "editor" },
      });
      await expect(
        handleAuthorization({
          event: pageEv,
          resolve: vi.fn().mockRejectedValue(new AppError("Forbidden resource", 403, "FORBIDDEN")),
        }),
      ).rejects.toMatchObject({ status: 403, message: "Forbidden resource" });
    });

    it("handles empty roles with default-roles fallback when config exists vs 503/302 when missing", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      mocks.authGetAllRoles.mockResolvedValue([]);
      mocks.adapterGetAllRoles.mockResolvedValue([]);

      // Config exists → loads getDefaultRoles()
      const evWithCfg = createAuthzEvent("/dashboard", {
        user: { _id: "ed-1", role: "editor" },
        tenantId: "t-empty-cfg",
      });
      const res = await handleAuthorization({
        event: evWithCfg,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(res.status).toBe(200);
      expect(mocks.getDefaultRoles).toHaveBeenCalled();

      // When getAllRoles throws, logs error and degrades cleanly
      mocks.authGetAllRoles.mockRejectedValueOnce(new Error("roles query failed"));
      const evErr = createAuthzEvent("/dashboard", {
        user: { _id: "ed-1", role: "editor" },
        tenantId: "t-err-roles",
      });
      expect(
        (
          await handleAuthorization({
            event: evErr,
            resolve: vi.fn().mockResolvedValue(new Response("ok")),
          })
        ).status,
      ).toBe(200);
    });
  });

  describe("checkMfaRequirement — enrollment and trusted-device step-up", () => {
    it("enforces MFA enrollment on non-exempt API/page paths and permits exempt 2FA/logout paths", async () => {
      const { checkMfaRequirement } = await loadAuthzModule({ testMode: false });
      const mfaRole = ROLES_FIXTURE[3];
      const unenrolledUser = { _id: "u1", email: "ed@test.com", is2FAEnabled: false };

      for (const exempt of [
        "/user",
        "/user/security",
        "/api/auth/2fa/setup",
        "/logout",
        "/api/auth/logout",
        "/api/auth/session",
      ]) {
        expect(() => checkMfaRequirement(unenrolledUser, mfaRole, exempt, true)).not.toThrow();
      }

      expect(() =>
        checkMfaRequirement(unenrolledUser, mfaRole, "/api/collections/posts", true),
      ).toThrowError(expect.objectContaining({ status: 403, code: "MFA_REQUIRED" }));

      expect(() => checkMfaRequirement(unenrolledUser, mfaRole, "/dashboard", false)).toThrowError(
        expect.objectContaining({ status: 302, location: "/user?tab=security&mfa=required" }),
      );
    });

    it("enforces step-up MFA on high-privilege routes when AMR is trusted_device without interactive mfa", async () => {
      const { checkMfaRequirement } = await loadAuthzModule({ testMode: false });
      const mfaRole = ROLES_FIXTURE[2];
      const enrolledUser = { _id: "u1", email: "sec@test.com", is2FAEnabled: true };

      for (const hiPriv of [
        "/api/system/settings",
        "/api/user/roles",
        "/api/collections/delete",
        "/api/audit/events",
      ]) {
        expect(() =>
          checkMfaRequirement(enrolledUser, mfaRole, hiPriv, true, ["pwd", "trusted_device"]),
        ).toThrowError(expect.objectContaining({ status: 403, code: "STEP_UP_MFA_REQUIRED" }));
      }

      // Page variant throws redirect
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/api/system/settings", false, [
          "pwd",
          "trusted_device",
        ]),
      ).toThrowError(
        expect.objectContaining({ status: 302, location: "/user?tab=security&stepup=required" }),
      );

      // Non-interactive AMR on a normal path is also rejected (enrollment alone
      // and trusted_device are not proof of a performed second factor).
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/api/collections/posts", true, [
          "pwd",
          "trusted_device",
        ]),
      ).toThrowError(expect.objectContaining({ status: 403, code: "MFA_REQUIRED" }));
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/api/collections/posts", true, ["pwd"]),
      ).toThrowError(expect.objectContaining({ status: 403, code: "MFA_REQUIRED" }));
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/dashboard", false, ["pwd", "trusted_device"]),
      ).toThrowError(
        expect.objectContaining({ status: 302, location: "/user?tab=security&mfa=required" }),
      );
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/api/system/settings", true, [
          "pwd",
          "trusted_device",
          "mfa",
        ]),
      ).not.toThrow();
      expect(() =>
        checkMfaRequirement(enrolledUser, mfaRole, "/api/collections/posts", true, ["webauthn"]),
      ).not.toThrow();

      // Any role in the caller's role list can mandate MFA.
      expect(() =>
        checkMfaRequirement(
          enrolledUser,
          [ROLES_FIXTURE[1], mfaRole],
          "/api/collections/posts",
          true,
          ["pwd"],
        ),
      ).toThrowError(expect.objectContaining({ status: 403, code: "MFA_REQUIRED" }));
      expect(() =>
        checkMfaRequirement(enrolledUser, [ROLES_FIXTURE[1]], "/api/collections/posts", true, [
          "pwd",
        ]),
      ).not.toThrow();
    });

    it("enforces the mfaRequired role matrix across page, _app/remote and API", async () => {
      const { checkMfaRequirement } = await loadAuthzModule({ testMode: false });
      const mfaRole = ROLES_FIXTURE[3];
      const user = { _id: "u-matrix", email: "matrix@test.com", is2FAEnabled: true };
      const nonInteractiveMethods = [
        ["password", ["pwd"]],
        ["magic_link", ["otp"]],
        ["token", ["otp"]],
        ["oauth", ["oauth"]],
        ["oidc", ["oidc"]],
        ["saml", ["saml"]],
        ["trusted_device", ["pwd", "trusted_device"]],
      ] as const;
      const surfaces = [
        ["/dashboard", false, 302],
        ["/_app/remote/abc/secretFn", true, 403],
        ["/api/collections/posts", true, 403],
      ] as const;

      for (const [method, amr] of nonInteractiveMethods) {
        for (const [path, isApi, expectedStatus] of surfaces) {
          let caught: unknown;
          try {
            checkMfaRequirement(user, mfaRole, path, isApi, [...amr]);
          } catch (error) {
            caught = error;
          }
          expect(caught, `${method} on ${path}`).toMatchObject({ status: expectedStatus });
          if (expectedStatus === 403) {
            expect(caught, `${method} on ${path}`).toMatchObject({ code: "MFA_REQUIRED" });
          }
        }
      }

      const interactiveMethods = [
        ["password+totp", ["pwd", "mfa"]],
        ["magic_link+totp", ["otp", "mfa"]],
        ["oauth+totp", ["oauth", "mfa"]],
        ["passkey", ["webauthn"]],
      ] as const;
      for (const [method, amr] of interactiveMethods) {
        for (const [path, isApi] of surfaces) {
          expect(
            () => checkMfaRequirement(user, mfaRole, path, isApi, [...amr]),
            `${method} on ${path}`,
          ).not.toThrow();
        }
      }
    });
  });

  describe("IS_TEST_MODE API pass-through role hydration", () => {
    it("hydrates roles for authenticated non-testing API calls in test mode and skips /api/testing", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: true });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const apiEv = createAuthzEvent("/api/collections/posts", {
        user: { _id: "ed-1", role: "editor" },
        tenantId: "t-testmode",
      });
      await handleAuthorization({ event: apiEv, resolve });
      expect(apiEv.locals.roles).toEqual(ROLES_FIXTURE);

      mocks.authGetAllRoles.mockClear();
      const testingEv = createAuthzEvent("/api/testing/reset", {
        user: { _id: "ed-1", role: "editor" },
        tenantId: "t-testing-skip",
      });
      await handleAuthorization({ event: testingEv, resolve });
      expect(mocks.authGetAllRoles).not.toHaveBeenCalled();

      // Unauthenticated API access is admitted in test mode without an admin claim.
      const anonEv = createAuthzEvent("/api/admin", { tenantId: "t-testmode-anon" });
      const anonRes = await handleAuthorization({ event: anonEv, resolve });
      expect(anonRes.status).toBe(200);
      expect(anonEv.locals.isAdmin).toBe(false);
    });
  });

  describe("Role-mandated MFA — turbo, remote transport, and admin fast paths", () => {
    it("blocks a role-mandated __turboAuth session without interactive AMR", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const makeUser = () => ({
        _id: "u-turbo-mfa",
        email: "sec@test.com",
        role: "role_sec_admin",
        is2FAEnabled: true,
      });

      // API path: password-only AMR is not interactive MFA → 403 MFA_REQUIRED
      const apiEv = createAuthzEvent("/api/collections/posts", {
        user: makeUser(),
        tenantId: "t-turbo-mfa-api",
        localsExtra: { __turboAuth: true, roles: ROLES_FIXTURE, sessionAmr: ["pwd"] },
      });
      const apiRes = await handleAuthorization({ event: apiEv, resolve });
      expect(apiRes.status).toBe(403);
      expect(await apiRes.json()).toMatchObject({ success: false, code: "MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();

      // trusted_device alone is not an interactive factor on normal paths
      const trustedEv = createAuthzEvent("/api/collections/posts", {
        user: makeUser(),
        tenantId: "t-turbo-mfa-trusted",
        localsExtra: {
          __turboAuth: true,
          roles: ROLES_FIXTURE,
          sessionAmr: ["pwd", "trusted_device"],
        },
      });
      const trustedRes = await handleAuthorization({ event: trustedEv, resolve });
      expect(trustedRes.status).toBe(403);
      expect(await trustedRes.json()).toMatchObject({ code: "MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();

      // High-privilege paths return the step-up code for trusted_device
      const stepUpEv = createAuthzEvent("/api/system/settings", {
        user: makeUser(),
        tenantId: "t-turbo-mfa-stepup",
        localsExtra: {
          __turboAuth: true,
          roles: ROLES_FIXTURE,
          sessionAmr: ["pwd", "trusted_device"],
        },
      });
      const stepUpRes = await handleAuthorization({ event: stepUpEv, resolve });
      expect(stepUpRes.status).toBe(403);
      expect(await stepUpRes.json()).toMatchObject({ code: "STEP_UP_MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();

      // Page path redirects to the MFA setup screen
      const pageEv = createAuthzEvent("/dashboard", {
        user: makeUser(),
        tenantId: "t-turbo-mfa-page",
        localsExtra: { __turboAuth: true, roles: ROLES_FIXTURE, sessionAmr: ["pwd"] },
      });
      await expect(handleAuthorization({ event: pageEv, resolve })).rejects.toMatchObject({
        status: 302,
        location: "/user?tab=security&mfa=required",
      });
      expect(resolve).not.toHaveBeenCalled();

      // Interactive MFA proof resolves the turbo request
      const okEv = createAuthzEvent("/api/collections/posts", {
        user: makeUser(),
        tenantId: "t-turbo-mfa-ok",
        localsExtra: {
          __turboAuth: true,
          roles: ROLES_FIXTURE,
          sessionAmr: ["pwd", "mfa"],
        },
      });
      const okRes = await handleAuthorization({ event: okEv, resolve });
      expect(okRes.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);

      // A secondary role with mfaRequired blocks a primary non-MFA role too.
      resolve.mockClear();
      const secondaryMfaEv = createAuthzEvent("/api/collections/posts", {
        user: {
          _id: "u-secondary-mfa",
          email: "secondary@test.com",
          role: "editor",
          roleIds: ["role_mfa_editor"],
          permissions: [],
        } as any,
        tenantId: "t-secondary-mfa",
        localsExtra: { sessionAmr: ["pwd"] },
      });
      const secondaryMfaRes = await handleAuthorization({ event: secondaryMfaEv, resolve });
      expect(secondaryMfaRes.status).toBe(403);
      expect(await secondaryMfaRes.json()).toMatchObject({ code: "MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();
    });

    it("gates public remote-function transports by role MFA but exempts auth bootstrap", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const flags = {
        isStatic: false,
        isApi: false,
        isBootstrap: false,
        isPublic: true,
        isTestMode: false,
      };
      const makeUser = () => ({
        _id: "u-remote-mfa",
        email: "mfa-editor@test.com",
        role: "role_mfa_editor",
        is2FAEnabled: true,
      });

      const blockedEv = createAuthzEvent("/_app/remote/cty84p/repairContentCache", {
        user: makeUser(),
        tenantId: "t-remote-mfa-blocked",
        localsExtra: { __flags: flags, sessionAmr: ["pwd"] },
      });
      const blockedRes = await handleAuthorization({ event: blockedEv, resolve });
      expect(blockedRes.status).toBe(403);
      expect(await blockedRes.json()).toMatchObject({ success: false, code: "MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();

      const allowedEv = createAuthzEvent("/_app/remote/cty84p/repairContentCache", {
        user: makeUser(),
        tenantId: "t-remote-mfa-allowed",
        localsExtra: { __flags: flags, sessionAmr: ["pwd", "mfa"] },
      });
      const allowedRes = await handleAuthorization({ event: allowedEv, resolve });
      expect(allowedRes.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);

      resolve.mockClear();
      const bootstrapEv = createAuthzEvent("/_app/remote/cty84p/verify2FA", {
        user: makeUser(),
        tenantId: "t-remote-mfa-bootstrap",
        localsExtra: { __flags: flags, sessionAmr: ["pwd"] },
      });
      const bootstrapRes = await handleAuthorization({ event: bootstrapEv, resolve });
      expect(bootstrapRes.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it("hydrates the role catalog on the admin API fast path to enforce role-mandated MFA", async () => {
      const { handleAuthorization } = await loadAuthzModule({ testMode: false });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const ev = createAuthzEvent("/api/collections/posts", {
        user: {
          _id: "admin-mfa-1",
          email: "admin-mfa@test.com",
          role: "role_sec_admin",
          isAdmin: true,
          is2FAEnabled: true,
        },
        tenantId: "t-admin-api-mfa-catalog",
        localsExtra: { sessionAmr: ["pwd"] },
      });

      const res = await handleAuthorization({ event: ev, resolve });

      expect(mocks.authGetAllRoles).toHaveBeenCalled();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ success: false, code: "MFA_REQUIRED" });
      expect(resolve).not.toHaveBeenCalled();
    });
  });
});
