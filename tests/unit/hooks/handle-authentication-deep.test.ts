/**
 * @file tests/unit/hooks/handle-authentication-deep.test.ts
 * @description Deep behavioral unit tests for handleAuthentication middleware and session/WS helpers.
 *
 * Features:
 * - `prewarmAuthenticationHotPaths` and lazy `initRotationRateLimiter` initialization
 * - Deterministic negative session cache (`isNegativeSessionHit` / TTL expiry) and 60s transient refresh cooldown
 * - Multi-layer session resolution: warm LRU + local/distributed revocation, `SessionStore` (`getSessionData` & `get`-only), Redis L2 (hit, idle expiry, revocation, error), and DB cold path (`validateSession` blocked/null, expired/deleted/transient `getSessionTokenData`/`getUserById`, adopted surface, `issuedAtFromSession`)
 * - `adoptSessionSurface` updating LRU, turbo surface, and distributed cache (including cache write error resilience)
 * - `handleSessionRotation` (active rotation, HTTP custom `COOKIE_PATH` vs HTTPS `__Host-`, `updateSessionExpiry` vs `destroySession` fallback, 15-min throttle, `ROTATION_GRACE_MS` successor re-issue on stale cookie, concurrent `rotationInFlight`, failure resilience)
 * - Demo mode: `getDemoTTLSeconds` (custom/default/error) and `handleDemoTenantAssignment` (existing cookie, HTTPS `__Host-` fallback, UUID generation + `seedDemoTenant` + error catch, authenticated demo session)
 * - `resolveSessionForWebSocket` and `resolveBearerTokenForWebSocket` (cache hits, negative hits, expiry/revocation/tenant mismatch, `!isDbConnected`, `admin-api` website tokens)
 * - `isApiKeyScopeAllowed` matrix, cached HTTP API key/website token hits & rejections, turbo fast-path handoff, upstream user reuse, multi-tenant mismatch 403 `FORBIDDEN_TENANT` vs global admin exemption, `Policy.STRIP_COOKIES`, and cache invalidation helpers
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";
import type { DatabaseId, ISODateString } from "@src/content/types";
import type { Role, User } from "@src/databases/auth/types";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { generateApiKey } from "@src/databases/auth/api-keys";
import { resetApiKeyUsageAccumulator } from "@src/databases/auth/api-key-usage-accumulator";
import {
  resetRevocationEpochs,
  revokeAllSessions,
  revokeUserSessions,
} from "@src/databases/auth/revocation-epoch";
import { hashCredentialSha256HexSync } from "@utils/security/credential-hash";
import { Policy } from "@src/hooks/policy";
import { logger } from "@utils/logger";

const mocks = vi.hoisted(() => ({
  privateSettings: new Map<string, unknown>(),
  publicSettings: new Map<string, unknown>(),
  publicSettingThrows: false,
  cacheGet: vi.fn(),
  cacheGetSync: vi.fn(),
  cacheSet: vi.fn(),
  cacheDelete: vi.fn(),
  cacheClearByTags: vi.fn(),
  cacheIsNegativeHit: vi.fn(),
  cacheRecordMiss: vi.fn(),
  getDistributedRevocationEpoch: vi.fn(),
  isDbConnected: vi.fn(() => true),
  getDbInitPromise: vi.fn(() => Promise.resolve()),
  seedDemoTenant: vi.fn(() => Promise.resolve()),
  sessionStore: {
    get: vi.fn(),
    getSessionData: vi.fn(),
    delete: vi.fn(),
  } as {
    get: ReturnType<typeof vi.fn>;
    getSessionData?: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  },
  authCreateSession: vi.fn(),
  authDestroySession: vi.fn(),
  dbAuth: {
    validateSession: undefined as ReturnType<typeof vi.fn> | undefined,
    getSessionTokenData: vi.fn(),
    getUserById: vi.fn(),
    updateSessionExpiry: vi.fn(),
    getApiKey: vi.fn(),
    updateApiKeyUsage: vi.fn().mockResolvedValue({ success: true }),
  },
  dbWebsiteTokensGetByHash: vi.fn(),
}));

vi.mock("$app/env", () => ({ dev: true, browser: false, building: false }));
vi.mock("$app/environment", () => ({ dev: true, browser: false, building: false }));

vi.mock("@src/services/core/settings-service", () => ({
  getPrivateSettingSync: vi.fn((key: string) => mocks.privateSettings.get(key)),
  getPublicSettingSync: vi.fn((key: string) => {
    if (mocks.publicSettingThrows) throw new Error("public settings unavailable");
    return mocks.publicSettings.get(key);
  }),
}));

vi.mock("@src/databases/cache/types", () => ({
  CacheCategory: {
    SESSION: "session",
  },
}));

vi.mock("@src/databases/cache/cache-service", () => ({
  SESSION_CACHE_TTL_MS: 86_400_000,
  CacheCategory: {
    SESSION: "session",
  },
  cacheService: {
    get: mocks.cacheGet,
    getSync: mocks.cacheGetSync,
    set: mocks.cacheSet,
    delete: mocks.cacheDelete,
    clearByTags: mocks.cacheClearByTags,
    isNegativeHit: mocks.cacheIsNegativeHit,
    recordMiss: mocks.cacheRecordMiss,
  },
}));

vi.mock("@src/databases/auth/revocation-publish.server", () => ({
  getDistributedRevocationEpoch: mocks.getDistributedRevocationEpoch,
  // Mirror the real predicate so the hook's scopes stay faithful to production.
  isDistributedSessionRevoked: vi.fn(
    async (
      userId: string | null | undefined,
      issuedAtMs: number | undefined,
      tenantId?: string | null,
    ) => {
      if (!issuedAtMs) return false;
      const [userEpoch, tenantEpoch, globalEpoch] = await Promise.all([
        userId ? mocks.getDistributedRevocationEpoch("user", userId, tenantId) : 0,
        tenantId ? mocks.getDistributedRevocationEpoch("tenant", tenantId) : 0,
        mocks.getDistributedRevocationEpoch("global"),
      ]);
      return (
        ((userEpoch as number) > 0 && issuedAtMs < (userEpoch as number)) ||
        ((tenantEpoch as number) > 0 && issuedAtMs < (tenantEpoch as number)) ||
        ((globalEpoch as number) > 0 && issuedAtMs < (globalEpoch as number))
      );
    },
  ),
  isDistributedSessionRevokedSync: vi.fn(() => false),
  registerTurboCacheEvictHooks: vi.fn(),
}));

vi.mock("@src/databases/auth/session-manager", () => ({
  getDefaultSessionStore: () => mocks.sessionStore,
}));

// The permission epoch is fixed so a session record can be pinned to it; the
// refresh path is exercised by its own suite (permission-epoch-revocation).
vi.mock("@src/databases/auth/permission-epoch.server", () => ({
  getPermissionEpoch: async () => 1,
  publishPermissionEpoch: async () => 1,
  resetPermissionEpochMemoForTests: () => {},
}));

vi.mock("@src/services/setup/seed", () => ({
  seedDemoTenant: mocks.seedDemoTenant,
}));

vi.mock("@src/databases/db", () => ({
  get dbAdapter() {
    return {
      auth: mocks.dbAuth,
      system: {
        websiteTokens: {
          getByTokenHash: mocks.dbWebsiteTokensGetByHash,
        },
      },
    };
  },
  auth: {
    createSession: mocks.authCreateSession,
    destroySession: mocks.authDestroySession,
  },
  isDbConnected: mocks.isDbConnected,
  getDbInitPromise: mocks.getDbInitPromise,
}));

import {
  handleAuthentication,
  isApiKeyScopeAllowed,
  prewarmAuthenticationHotPaths,
  resolveBearerTokenForWebSocket,
  resolveSessionForWebSocket,
} from "@src/hooks/handle-authentication";
import {
  adoptSessionSurface,
  clearAllSessionCaches,
  invalidateSessionCache,
  invalidateUserSessionCaches,
  primeSessionMemoryCache,
} from "@src/databases/auth/session-cache";
import { clearTurboAuthCache, setTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { resetMultiTenantCache } from "@utils/tenant-isolation.server";

interface AuthEventOptions {
  method?: string;
  protocol?: "http:" | "https:";
  hostname?: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  sessionCookie?: string;
  localsExtra?: Record<string, unknown>;
}

function createAuthEvent(pathname: string, options: AuthEventOptions = {}): RequestEvent {
  const protocol = options.protocol ?? "http:";
  const hostname = options.hostname ?? "localhost";
  const url = new URL(pathname, `${protocol}//${hostname}`);
  const headers = new Headers(options.headers);
  if (process.env.TEST_API_SECRET) headers.set("x-test-secret", process.env.TEST_API_SECRET);
  const cookieStore: Record<string, string> = { ...options.cookies };
  if (options.sessionCookie) {
    const isSecure = protocol === "https:" && hostname !== "localhost";
    cookieStore[isSecure ? `__Host-${SESSION_COOKIE_NAME}` : SESSION_COOKIE_NAME] =
      options.sessionCookie;
  }

  return {
    url,
    request: new Request(url.toString(), { method: options.method ?? "GET", headers }),
    cookies: {
      get: vi.fn((name: string) => cookieStore[name] ?? null),
      set: vi.fn((name: string, value: string) => {
        cookieStore[name] = value;
      }),
      delete: vi.fn((name: string) => {
        delete cookieStore[name];
      }),
    },
    locals: {
      user: null,
      tenantId: null,
      ...options.localsExtra,
    },
    params: {},
    route: { id: pathname },
    getClientAddress: () => "198.51.100.10",
  } as unknown as RequestEvent;
}

const FUTURE_ISO = new Date(Date.now() + 86_400_000).toISOString() as ISODateString;

describe("handleAuthentication — deep behavioral coverage", () => {
  let savedTestMode: string | undefined;
  let savedTestSecret: string | undefined;

  beforeEach(() => {
    savedTestMode = process.env.TEST_MODE;
    savedTestSecret = process.env.TEST_API_SECRET;
    process.env.TEST_API_SECRET = "unit-test-secret";
    vi.clearAllMocks();
    mocks.privateSettings.clear();
    mocks.publicSettings.clear();
    mocks.publicSettingThrows = false;
    mocks.privateSettings.set("JWT_SECRET_KEY", "test-jwt-secret-key-at-least-32-chars!!");

    mocks.cacheGet.mockResolvedValue(null);
    mocks.cacheGetSync.mockReturnValue(null);
    mocks.cacheSet.mockResolvedValue(undefined);
    mocks.cacheDelete.mockResolvedValue(true);
    mocks.cacheClearByTags.mockResolvedValue(undefined);
    mocks.cacheIsNegativeHit.mockReturnValue(false);
    mocks.getDistributedRevocationEpoch.mockResolvedValue(0);
    mocks.isDbConnected.mockReturnValue(true);
    mocks.getDbInitPromise.mockResolvedValue(undefined);
    mocks.seedDemoTenant.mockResolvedValue(undefined);

    mocks.sessionStore.get = vi.fn().mockResolvedValue(null);
    mocks.sessionStore.getSessionData = vi.fn().mockResolvedValue(null);
    mocks.sessionStore.delete = vi.fn().mockResolvedValue(undefined);

    mocks.dbAuth.validateSession = undefined;
    mocks.dbAuth.getSessionTokenData = vi.fn().mockResolvedValue({ success: true, data: null });
    mocks.dbAuth.getUserById = vi.fn().mockResolvedValue({ success: true, data: null });
    mocks.dbAuth.updateSessionExpiry = vi.fn().mockResolvedValue({ success: true });
    mocks.dbAuth.getApiKey = vi.fn().mockResolvedValue({ success: false, data: null });
    mocks.dbWebsiteTokensGetByHash = vi.fn().mockResolvedValue({ success: false, data: null });

    mocks.authCreateSession.mockResolvedValue(null);
    mocks.authDestroySession.mockResolvedValue(undefined);

    clearAllSessionCaches();
    clearTurboAuthCache();
    resetRevocationEpochs();
    resetMultiTenantCache();
    resetApiKeyUsageAccumulator();
  });

  afterEach(() => {
    if (savedTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = savedTestMode;
    if (savedTestSecret === undefined) delete process.env.TEST_API_SECRET;
    else process.env.TEST_API_SECRET = savedTestSecret;
    clearAllSessionCaches();
    clearTurboAuthCache();
    resetRevocationEpochs();
    resetMultiTenantCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("Prewarm, negative session cache, and transient cooldown", () => {
    it("prewarms settings, rotation rate limiter, and session manager cleanly", () => {
      expect(() => prewarmAuthenticationHotPaths()).not.toThrow();
      // Second call hits cached rotationRateLimiter fast return
      expect(() => prewarmAuthenticationHotPaths()).not.toThrow();
    });

    it("short-circuits repeated invalid sessions via negative cache and expires after 60s TTL", async () => {
      process.env.TEST_MODE = "false";
      vi.useFakeTimers();
      mocks.dbAuth.getSessionTokenData.mockResolvedValue({ success: true, data: null });

      const ev1 = createAuthEvent("/dashboard", { sessionCookie: "neg-sess-1" });
      await handleAuthentication({
        event: ev1,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      expect(ev1.cookies.delete).toHaveBeenCalled();

      // Second request hits negative cache without calling DB
      const ev2 = createAuthEvent("/dashboard", { sessionCookie: "neg-sess-1" });
      await handleAuthentication({
        event: ev2,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      expect(ev2.locals.user).toBeNull();

      // Advance past NEGATIVE_CACHE_TTL_MS (60s) → negative entry evicted, DB queried again
      vi.advanceTimersByTime(61_000);
      const ev3 = createAuthEvent("/dashboard", { sessionCookie: "neg-sess-1" });
      await handleAuthentication({
        event: ev3,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(2);
    });

    it("enforces 60s lastRefreshAttempt cooldown after transient lookup failure without deleting cookie", async () => {
      process.env.TEST_MODE = "false";
      mocks.dbAuth.getSessionTokenData.mockResolvedValue({ success: false });

      const ev1 = createAuthEvent("/dashboard", { sessionCookie: "trans-sess-1" });
      await handleAuthentication({
        event: ev1,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      expect(ev1.cookies.delete).not.toHaveBeenCalled();

      // Second call inside 60s cooldown returns transient immediately without hitting DB
      const ev2 = createAuthEvent("/dashboard", { sessionCookie: "trans-sess-1" });
      await handleAuthentication({
        event: ev2,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      expect(ev2.cookies.delete).not.toHaveBeenCalled();
    });
  });

  describe("Multi-layer session resolution (LRU revocation, SessionStore, Redis L2, DB cold paths)", () => {
    it("revokes warm LRU sessions on local and distributed revocation epochs", async () => {
      const user = { _id: "u-rev-1", email: "rev@test.com", role: "editor" } as User;
      primeSessionMemoryCache("sess-rev-local", user, null);
      clearTurboAuthCache(); // force getUserFromSession LRU check
      revokeUserSessions("u-rev-1");

      const evLocal = createAuthEvent("/dashboard", { sessionCookie: "sess-rev-local" });
      await handleAuthentication({
        event: evLocal,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evLocal.locals.user).toBeNull();
      expect(evLocal.cookies.delete).toHaveBeenCalled();

      // Distributed user revocation marker
      resetRevocationEpochs();
      primeSessionMemoryCache("sess-rev-dist", user, "tenant-r" as DatabaseId);
      clearTurboAuthCache();
      mocks.getDistributedRevocationEpoch.mockImplementation(async (scope: string) =>
        scope === "user" ? Date.now() + 10_000 : 0,
      );

      const evDist = createAuthEvent("/dashboard", {
        sessionCookie: "sess-rev-dist",
        localsExtra: { tenantId: "tenant-r" },
      });
      await handleAuthentication({
        event: evDist,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evDist.locals.user).toBeNull();
      expect(evDist.cookies.delete).toHaveBeenCalled();
    });

    it("resolves sessions from SessionStore (both getSessionData and get-only) and enforces revocation there", async () => {
      const storedUser = {
        _id: "u-store-1",
        email: "store@test.com",
        role: "editor",
        password: "secret-hash-must-be-stripped",
      };
      mocks.sessionStore.getSessionData!.mockResolvedValueOnce({
        user: storedUser,
        amr: ["pwd", "mfa"],
        mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
        permMask: 7n,
        permRev: 1,
        issuedAtMs: Date.now() - 1000,
      });

      const ev1 = createAuthEvent("/dashboard", { sessionCookie: "sess-store-data" });
      await handleAuthentication({
        event: ev1,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(ev1.locals.user?._id).toBe("u-store-1");
      expect((ev1.locals.user as unknown as Record<string, unknown>).password).toBeUndefined();
      expect(ev1.locals.sessionAmr).toEqual(["pwd", "mfa"]);
      expect(ev1.locals.permMask).toBe(7n);

      // Revoked entry in getSessionData is rejected
      mocks.sessionStore.getSessionData!.mockResolvedValueOnce({
        user: { _id: "u-store-rev", email: "r@test.com", role: "editor" },
        issuedAtMs: Date.now() - 10_000,
      });
      revokeAllSessions();
      const evRev = createAuthEvent("/dashboard", { sessionCookie: "sess-store-rev" });
      await handleAuthentication({
        event: evRev,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evRev.locals.user).toBeNull();

      // get-only store (no getSessionData)
      resetRevocationEpochs();
      mocks.sessionStore.getSessionData = undefined;
      mocks.sessionStore.get.mockResolvedValueOnce({
        _id: "u-get-only",
        email: "g@test.com",
        role: "editor",
        issuedAtMs: Date.now(),
      });
      const evGetOnly = createAuthEvent("/dashboard", { sessionCookie: "sess-get-only" });
      await handleAuthentication({
        event: evGetOnly,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evGetOnly.locals.user?._id).toBe("u-get-only");

      // Store throwing falls through cleanly to Redis/DB
      mocks.sessionStore.get.mockRejectedValueOnce(new Error("store crash"));
      mocks.cacheGet.mockResolvedValueOnce({
        user: { _id: "u-redis-1", email: "redis@test.com", role: "editor" },
        timestamp: Date.now(),
        issuedAtMs: Date.now(),
      });
      const evRedis = createAuthEvent("/dashboard", { sessionCookie: "sess-redis-hit" });
      await handleAuthentication({
        event: evRedis,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evRedis.locals.user?._id).toBe("u-redis-1");
    });

    it("enforces idle timeout and revocation on Redis L2 entries and falls through on Redis read errors", async () => {
      mocks.privateSettings.set("SESSION_IDLE_HOURS", 1);
      mocks.cacheGet.mockResolvedValueOnce({
        user: { _id: "u-idle-redis", email: "idle@test.com", role: "editor" },
        timestamp: Date.now() - 2 * 60 * 60 * 1000, // 2h idle > 1h limit
        issuedAtMs: Date.now() - 2 * 60 * 60 * 1000,
      });

      const evIdle = createAuthEvent("/dashboard", { sessionCookie: "sess-redis-idle" });
      await handleAuthentication({
        event: evIdle,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evIdle.locals.user).toBeNull();
      expect(evIdle.cookies.delete).toHaveBeenCalled();

      // Redis error falls through to DB validateSession
      mocks.privateSettings.delete("SESSION_IDLE_HOURS");
      mocks.cacheGet.mockRejectedValueOnce(new Error("redis timeout"));
      mocks.dbAuth.validateSession = vi.fn().mockResolvedValueOnce({
        success: true,
        data: { _id: "u-blocked", email: "b@test.com", role: "editor", blocked: true },
      });
      const evBlocked = createAuthEvent("/dashboard", { sessionCookie: "sess-db-blocked" });
      await handleAuthentication({
        event: evBlocked,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evBlocked.locals.user).toBeNull();
      expect(evBlocked.cookies.delete).toHaveBeenCalled();
    });

    it("handles DB cold path: expired session, missing user, transient user error, has2fa AMR, Date issuedAt, and adopted surface", async () => {
      // Expired session
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u1", expiresAt: "2020-01-01T00:00:00.000Z" },
      });
      const evExp = createAuthEvent("/dashboard", { sessionCookie: "sess-expired" });
      await handleAuthentication({
        event: evExp,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evExp.locals.user).toBeNull();
      expect(evExp.cookies.delete).toHaveBeenCalled();

      // User deleted (success:true, data:null)
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-gone", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({ success: true, data: null });
      const evGone = createAuthEvent("/dashboard", { sessionCookie: "sess-user-gone" });
      await handleAuthentication({
        event: evGone,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evGone.locals.user).toBeNull();
      expect(evGone.cookies.delete).toHaveBeenCalled();

      // Transient getUserById failure keeps cookie
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-busy", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({ success: false, message: "sqlite busy" });
      const evBusy = createAuthEvent("/dashboard", { sessionCookie: "sess-user-busy" });
      await handleAuthentication({
        event: evBusy,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evBusy.locals.user).toBeNull();
      expect(evBusy.cookies.delete).not.toHaveBeenCalled();

      // DB crash in getSessionTokenData keeps cookie (transient)
      mocks.dbAuth.getSessionTokenData.mockRejectedValueOnce(new Error("connection reset"));
      const evCrash = createAuthEvent("/dashboard", { sessionCookie: "sess-db-crash" });
      await handleAuthentication({
        event: evCrash,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evCrash.locals.user).toBeNull();
      expect(evCrash.cookies.delete).not.toHaveBeenCalled();

      // Valid DB session with a legacy has2fa flag (no persisted AMR), Date createdAt,
      // adopted surface, and cacheService.set failure. Enrollment/legacy flags must
      // never fabricate an interactive MFA claim.
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: {
          user_id: "u-2fa",
          expiresAt: FUTURE_ISO,
          has2fa: true,
          createdAt: new Date(Date.now() - 5000),
          ipAddress: "10.0.0.1",
          userAgent: "OldBrowser/1.0",
        },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: { _id: "u-2fa", email: "a@b.de", role: "editor" },
      });
      // First cacheGet is Redis session (null), second is session-surface (adopted IP + UA matching request)
      mocks.cacheGet
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ip: "127.0.0.1", userAgent: "NewBrowser/2.0" });
      mocks.cacheSet.mockRejectedValueOnce(new Error("redis write fail"));

      const ev2fa = createAuthEvent("/dashboard", {
        sessionCookie: "sess-2fa",
        headers: { "user-agent": "NewBrowser/2.0" },
      });
      await handleAuthentication({
        event: ev2fa,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(ev2fa.locals.user?._id).toBe("u-2fa");
      expect(ev2fa.locals.sessionAmr).toEqual(["pwd"]);
      expect(ev2fa.locals.mfaVerifiedAt).toBeUndefined();
      expect(ev2fa.locals.sessionRisk).toBe("allow");
      expect(ev2fa.locals.sessionBoundUserAgent).toBe("NewBrowser/2.0");

      // Persisted AMR + mfaVerifiedAt from the session row are restored on reload.
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: {
          user_id: "u-persisted-mfa",
          expiresAt: FUTURE_ISO,
          amr: ["pwd", "mfa"],
          mfaVerifiedAt: "2026-12-01T10:00:00.000Z",
        },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: { _id: "u-persisted-mfa", email: "mfa@b.de", role: "editor" },
      });
      const evPersisted = createAuthEvent("/dashboard", { sessionCookie: "sess-persisted-mfa" });
      await handleAuthentication({
        event: evPersisted,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evPersisted.locals.sessionAmr).toEqual(["pwd", "mfa"]);
      expect(evPersisted.locals.mfaVerifiedAt).toBe("2026-12-01T10:00:00.000Z");
    });

    it("adopts a new browser surface via adoptSessionSurface and suppresses step-up risk", async () => {
      const user = { _id: "u-adopt", email: "adopt@test.com", role: "editor" } as User;
      primeSessionMemoryCache("sess-adopt", user, null);
      mocks.cacheSet.mockRejectedValueOnce(new Error("cache write warn"));

      await adoptSessionSurface("sess-adopt", "127.0.0.1", "AdoptedAgent/3.0", null);
      expect(mocks.cacheSet).toHaveBeenCalledWith(
        "session-surface:sess-adopt",
        { ip: "127.0.0.1", userAgent: "AdoptedAgent/3.0" },
        86400,
        "global",
        expect.anything(),
      );

      clearTurboAuthCache();
      const ev = createAuthEvent("/dashboard", {
        sessionCookie: "sess-adopt",
        headers: { "user-agent": "AdoptedAgent/3.0" },
      });
      await handleAuthentication({
        event: ev,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(ev.locals.sessionRisk).toBe("allow");
      expect(ev.locals.sessionBoundUserAgent).toBe("AdoptedAgent/3.0");
    });
  });

  describe("Session rotation and rotation grace window", () => {
    it("rotates active sessions outside TEST_MODE, retires predecessor, re-issues successor on stale cookie, and falls back to destroySession", async () => {
      process.env.TEST_MODE = "false";
      mocks.privateSettings.set("COOKIE_PATH", "/cms");
      const user = { _id: "u-rot", email: "rot@test.com", role: "editor" } as User;
      primeSessionMemoryCache("sess-old-1", user, null);
      clearTurboAuthCache(); // enter full session branch where handleSessionRotation runs

      mocks.authCreateSession.mockResolvedValueOnce({ _id: "sess-new-1" });
      mocks.dbAuth.updateSessionExpiry.mockResolvedValueOnce({ success: true });

      const ev1 = createAuthEvent("/dashboard", {
        sessionCookie: "sess-old-1",
        headers: { "user-agent": "Chrome/120", "x-device-id": "dev-1" },
      });
      await handleAuthentication({
        event: ev1,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });

      expect(mocks.authCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: "u-rot",
          deviceId: "dev-1",
          isRotation: true,
        }),
      );
      expect(ev1.cookies.set).toHaveBeenCalledWith(
        SESSION_COOKIE_NAME,
        "sess-new-1",
        expect.objectContaining({ path: "/cms", httpOnly: true, sameSite: "lax" }),
      );
      expect(mocks.dbAuth.updateSessionExpiry).toHaveBeenCalledWith(
        "sess-old-1",
        expect.any(String),
      );
      expect(mocks.authDestroySession).not.toHaveBeenCalled();
      expect(ev1.locals.session_id).toBe("sess-new-1");

      // Stale in-flight request carrying sess-old-1 hits invalid DB lookup → re-issues successor instead of deleting cookie
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({ success: true, data: null });
      const evStale = createAuthEvent("/dashboard", { sessionCookie: "sess-old-1" });
      await handleAuthentication({
        event: evStale,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evStale.cookies.delete).not.toHaveBeenCalled();
      expect(evStale.cookies.set).toHaveBeenCalledWith(
        SESSION_COOKIE_NAME,
        "sess-new-1",
        expect.objectContaining({ path: "/cms" }),
      );

      // HTTPS rotation where updateSessionExpiry fails → falls back to auth.destroySession and uses __Host- with path "/"
      primeSessionMemoryCache("sess-https-old", user, null);
      clearTurboAuthCache();
      mocks.authCreateSession.mockResolvedValueOnce({ _id: "sess-https-new" });
      mocks.dbAuth.updateSessionExpiry.mockResolvedValueOnce({ success: false });

      const evHttps = createAuthEvent("/dashboard", {
        protocol: "https:",
        hostname: "cms.example.com",
        sessionCookie: "sess-https-old",
      });
      await handleAuthentication({
        event: evHttps,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evHttps.cookies.set).toHaveBeenCalledWith(
        `__Host-${SESSION_COOKIE_NAME}`,
        "sess-https-new",
        expect.objectContaining({ path: "/", secure: true, sameSite: "strict" }),
      );
      expect(mocks.authDestroySession).toHaveBeenCalledWith("sess-https-old");

      // Rotation creation throwing is caught and logged without breaking request
      primeSessionMemoryCache("sess-rot-err", user, null);
      clearTurboAuthCache();
      mocks.authCreateSession.mockRejectedValueOnce(new Error("insert session failed"));
      const evRotErr = createAuthEvent("/dashboard", { sessionCookie: "sess-rot-err" });
      const resErr = await handleAuthentication({
        event: evRotErr,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(resErr.status).toBe(200);
      expect(evRotErr.locals.user?._id).toBe("u-rot");
    });
  });

  describe("Demo mode (getDemoTTLSeconds and handleDemoTenantAssignment)", () => {
    it("reads existing demo tenant cookie on HTTP and requires __Host- prefix on HTTPS", async () => {
      mocks.privateSettings.set("DEMO", true);
      resetMultiTenantCache();

      const evHttp = createAuthEvent("/dashboard", {
        cookies: { demo_tenant_id: "demo-existing-1" },
      });
      await handleAuthentication({
        event: evHttp,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evHttp.locals.tenantId).toBe("demo-existing-1");
      expect(mocks.seedDemoTenant).not.toHaveBeenCalled();

      // HTTPS requires __Host-demo_tenant_id (ignores unprefixed demo_tenant_id)
      const evHttpsHost = createAuthEvent("/dashboard", {
        protocol: "https:",
        hostname: "demo.example.com",
        cookies: { "__Host-demo_tenant_id": "demo-host-https" },
      });
      await handleAuthentication({
        event: evHttpsHost,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evHttpsHost.locals.tenantId).toBe("demo-host-https");
      expect(mocks.seedDemoTenant).not.toHaveBeenCalled();

      const evHttpsUnprefixed = createAuthEvent("/dashboard", {
        protocol: "https:",
        hostname: "demo.example.com",
        cookies: { demo_tenant_id: "demo-legacy-https" },
      });
      await handleAuthentication({
        event: evHttpsUnprefixed,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evHttpsUnprefixed.locals.tenantId).not.toBe("demo-legacy-https");
      expect(evHttpsUnprefixed.locals.tenantId).toBeTruthy();
      expect(mocks.seedDemoTenant).toHaveBeenCalledWith(
        expect.anything(),
        evHttpsUnprefixed.locals.tenantId,
      );
    });

    it("generates a new demo tenant UUID, applies DEMO_TTL cookie maxAge (and fallback on error), and seeds tenant", async () => {
      mocks.privateSettings.set("DEMO", true);
      mocks.publicSettings.set("DEMO_TTL", 45);
      resetMultiTenantCache();

      const ev1 = createAuthEvent("/dashboard");
      await handleAuthentication({
        event: ev1,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(ev1.locals.tenantId).toBeTruthy();
      expect(ev1.cookies.set).toHaveBeenCalledWith(
        "demo_tenant_id",
        ev1.locals.tenantId,
        expect.objectContaining({ httpOnly: true, sameSite: "lax", maxAge: 45 * 60 }),
      );
      expect(mocks.seedDemoTenant).toHaveBeenCalledWith(expect.anything(), ev1.locals.tenantId);

      // Public settings throwing falls back to 3600s and seedDemoTenant error is swallowed
      mocks.publicSettingThrows = true;
      mocks.seedDemoTenant.mockRejectedValueOnce(new Error("seed failed"));
      const ev2 = createAuthEvent("/dashboard", {
        protocol: "https:",
        hostname: "demo.example.com",
      });
      const res2 = await handleAuthentication({
        event: ev2,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(res2.status).toBe(200);
      expect(ev2.cookies.set).toHaveBeenCalledWith(
        "__Host-demo_tenant_id",
        ev2.locals.tenantId,
        expect.objectContaining({ secure: true, maxAge: 3600 }),
      );
    });

    it("assigns demo tenant when an invalid session cookie is present or for an authenticated user without tenantId", async () => {
      mocks.privateSettings.set("DEMO", true);
      resetMultiTenantCache();
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({ success: true, data: null });

      const evBadSess = createAuthEvent("/dashboard", { sessionCookie: "stale-demo-sess" });
      await handleAuthentication({
        event: evBadSess,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evBadSess.locals.tenantId).toBeTruthy();
      expect(mocks.seedDemoTenant).toHaveBeenCalledTimes(1);

      // Authenticated warm turbo session without demo cookie triggers handleDemoTenantAssignment via bindWarmTurboTenant
      const adminUser = { _id: "u-demo-admin", email: "a@demo.com", role: "admin" } as User;
      setTurboAuthContext("sess-demo-turbo", adminUser, [], null, undefined, undefined, {
        mfaPolicyKnown: true,
      });
      const evTurbo = createAuthEvent("/dashboard", { sessionCookie: "sess-demo-turbo" });
      await handleAuthentication({
        event: evTurbo,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(evTurbo.locals.tenantId).toBeTruthy();
      expect((evTurbo.locals as unknown as Record<string, unknown>).__turboAuth).toBe(true);
    });
  });

  describe("WebSocket session & bearer token resolution", () => {
    it("resolves valid and invalid sessions via resolveSessionForWebSocket", async () => {
      const user = {
        _id: "u-ws-1",
        email: "ws@test.com",
        role: "editor",
        tenantId: "t-ws",
      } as User;
      const mfaVerifiedAt = "2026-12-01T10:00:00.000Z";
      primeSessionMemoryCache(
        "sess-ws-ok",
        user,
        "t-ws" as DatabaseId,
        ["pwd", "mfa"],
        mfaVerifiedAt,
      );

      const okRes = await resolveSessionForWebSocket("sess-ws-ok", {
        tenantId: "t-ws" as DatabaseId,
      });
      expect(okRes).toEqual({
        ok: true,
        user: expect.objectContaining({ _id: "u-ws-1" }),
        tenantId: "t-ws",
        amr: ["pwd", "mfa"],
        mfaVerifiedAt,
      });

      const badRes = await resolveSessionForWebSocket("sess-ws-missing");
      expect(badRes).toEqual({ ok: false });
    });

    it("covers resolveBearerTokenForWebSocket cache hits, negative hits, expiry, tenant mismatch, and admin-api tokens", async () => {
      expect(await resolveBearerTokenForWebSocket("   ")).toEqual({ ok: false });

      const { full: apiKey } = generateApiKey();

      // Negative cache hit for API key
      mocks.cacheIsNegativeHit.mockReturnValueOnce(true);
      expect(await resolveBearerTokenForWebSocket(apiKey)).toEqual({ ok: false });

      // Positive cache hit for API key: revoked / expired / tenant mismatch / scope denied / valid
      mocks.cacheGetSync.mockReturnValueOnce({ revoked: true, user: {}, tenantId: "t1" });
      expect(await resolveBearerTokenForWebSocket(apiKey)).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        expiresAt: "2020-01-01T00:00:00.000Z",
        user: {},
        tenantId: "t1",
      });
      expect(await resolveBearerTokenForWebSocket(apiKey)).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        user: { _id: "apikey:1", scopes: ["content:read"] },
        tenantId: "t-other",
      });
      expect(
        await resolveBearerTokenForWebSocket(apiKey, { tenantId: "t1" as DatabaseId }),
      ).toEqual({
        ok: false,
      });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        user: { _id: "apikey:1", scopes: ["content:write"] },
        tenantId: "t1",
      });
      expect(
        await resolveBearerTokenForWebSocket(apiKey, { tenantId: "t1" as DatabaseId }),
      ).toEqual({
        ok: false,
      });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        user: { _id: "apikey:1", scopes: ["content:read"] },
        tenantId: "t1",
      });
      const cachedOk = await resolveBearerTokenForWebSocket(apiKey, {
        tenantId: "t1" as DatabaseId,
      });
      expect(cachedOk.ok).toBe(true);

      // Disconnected DB returns { ok: false } for both API key and website token
      mocks.isDbConnected.mockReturnValueOnce(false);
      expect(await resolveBearerTokenForWebSocket(apiKey)).toEqual({ ok: false });

      // Website token: negative hit, cached revoked/expired/tenant-mismatch/valid, DB admin-api & expired
      mocks.cacheIsNegativeHit.mockReturnValueOnce(true);
      expect(await resolveBearerTokenForWebSocket("wt-neg")).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({ revoked: true, user: {}, tenantId: "t1" });
      expect(await resolveBearerTokenForWebSocket("wt-rev")).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        expiresAt: "2020-01-01T00:00:00.000Z",
        user: {},
        tenantId: "t1",
      });
      expect(await resolveBearerTokenForWebSocket("wt-exp")).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        user: { _id: "token:1" },
        tenantId: "t-wrong",
      });
      expect(
        await resolveBearerTokenForWebSocket("wt-mt", { tenantId: "t1" as DatabaseId }),
      ).toEqual({ ok: false });

      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: false,
        user: { _id: "token:1", role: "admin" },
        tenantId: "t1",
      });
      const wtCached = await resolveBearerTokenForWebSocket("wt-ok", {
        tenantId: "t1" as DatabaseId,
      });
      expect(wtCached.ok).toBe(true);

      // DB website token: admin-api with cacheSet error swallowed
      mocks.dbWebsiteTokensGetByHash.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "wt-admin-1",
          name: "Admin Token",
          type: "admin-api",
          permissions: ["*"],
          tenantId: "t1",
        },
      });
      mocks.cacheSet.mockRejectedValueOnce(new Error("cache down"));
      const wtAdmin = await resolveBearerTokenForWebSocket("wt-admin-secret", {
        tenantId: "t1" as DatabaseId,
      });
      expect(wtAdmin.ok).toBe(true);
      if (wtAdmin.ok) {
        expect(wtAdmin.user.role).toBe("admin");
        expect(wtAdmin.user.isAdmin).toBe(true);
      }

      // Expired DB website token
      mocks.dbWebsiteTokensGetByHash.mockResolvedValueOnce({
        success: true,
        data: { _id: "wt-exp-2", name: "Old", expiresAt: "2020-01-01T00:00:00.000Z" },
      });
      expect(await resolveBearerTokenForWebSocket("wt-exp-db")).toEqual({ ok: false });

      // Missing DB website token records miss
      mocks.dbWebsiteTokensGetByHash.mockResolvedValueOnce({ success: false, data: null });
      expect(await resolveBearerTokenForWebSocket("wt-missing")).toEqual({ ok: false });
      expect(mocks.cacheRecordMiss).toHaveBeenCalledWith(
        `apitoken:${hashCredentialSha256HexSync("wt-missing")}`,
        null,
      );
    });
  });

  describe("API key scopes, cached Bearer hits, turbo handoff, multi-tenant mismatch, and cache helpers", () => {
    it("evaluates isApiKeyScopeAllowed across all HTTP methods and scope shapes", () => {
      expect(isApiKeyScopeAllowed([], "DELETE")).toBe(true);
      expect(isApiKeyScopeAllowed(undefined, "POST")).toBe(true);
      expect(isApiKeyScopeAllowed(["admin"], "DELETE")).toBe(true);
      expect(isApiKeyScopeAllowed(["*"], "PATCH")).toBe(true);
      expect(isApiKeyScopeAllowed(["read"], "HEAD")).toBe(true);
      expect(isApiKeyScopeAllowed(["delete"], "DELETE")).toBe(true);
      expect(isApiKeyScopeAllowed(["write"], "PURGE")).toBe(true);
      expect(isApiKeyScopeAllowed(["posts:*"], "DELETE", "/api/posts/1")).toBe(true);
      expect(isApiKeyScopeAllowed(["posts:read"], "GET", "/api/posts/1")).toBe(true);
      expect(isApiKeyScopeAllowed(["posts:read"], "GET", "/api/users/1")).toBe(false);
      expect(isApiKeyScopeAllowed(["posts:write"], "POST", "/api/media/upload")).toBe(false);
      expect(isApiKeyScopeAllowed(["graphql"], "POST", "/api/graphql")).toBe(true);
      expect(isApiKeyScopeAllowed(["collection"], "GET", "/api/collections/posts")).toBe(true);
      expect(isApiKeyScopeAllowed(["graphql"], "GET", "/dashboard")).toBe(false);
      expect(isApiKeyScopeAllowed(["graphql"], "GET")).toBe(false);
    });

    it("handles cached HTTP API key rejections (expired/revoked/tenant-mismatch/scope-denied) and valid cache hit", async () => {
      const { full: key } = generateApiKey();
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      // Expired cached key → 401 + invalidation
      mocks.cacheGetSync.mockReturnValueOnce({
        user: { _id: "apikey:k1", username: "K1", permissions: [] },
        tenantId: "t1",
        expiresAt: "2020-01-01T00:00:00.000Z",
        revoked: false,
      });
      const expRes = await handleAuthentication({
        event: createAuthEvent("/api/collections/posts", {
          headers: { Authorization: `Bearer ${key}` },
          localsExtra: { tenantId: "t1" },
        }),
        resolve,
      });
      expect(expRes.status).toBe(401);
      expect(await expRes.json()).toMatchObject({
        code: "API_KEY_INVALID",
        error: "API key expired",
      });
      expect(resolve).not.toHaveBeenCalled();

      // Revoked cached key → 401
      mocks.cacheGetSync.mockReturnValueOnce({
        user: { _id: "apikey:k2", username: "K2", permissions: [] },
        tenantId: "t1",
        revoked: true,
      });
      const revRes = await handleAuthentication({
        event: createAuthEvent("/api/collections/posts", {
          headers: { Authorization: `Bearer ${key}` },
        }),
        resolve,
      });
      expect(revRes.status).toBe(401);
      expect(await revRes.json()).toMatchObject({ error: "API key revoked" });

      // Scope denied on cached key → 403 API_KEY_SCOPE_DENIED
      mocks.cacheGetSync.mockReturnValueOnce({
        user: { _id: "apikey:k3", username: "K3", permissions: [], scopes: ["content:read"] },
        tenantId: "t1",
        revoked: false,
      });
      const scopeRes = await handleAuthentication({
        event: createAuthEvent("/api/collections/posts", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}` },
        }),
        resolve,
      });
      expect(scopeRes.status).toBe(403);
      expect(await scopeRes.json()).toMatchObject({ code: "API_KEY_SCOPE_DENIED" });

      // Valid cached key → authenticates without DB call
      mocks.cacheGetSync.mockReturnValueOnce({
        user: {
          _id: "apikey:k4",
          username: "K4",
          permissions: ["collections:read"],
          scopes: ["read"],
        },
        tenantId: "t1",
        revoked: false,
      });
      const okEv = createAuthEvent("/api/collections/posts", {
        headers: { Authorization: `Bearer ${key}` },
      });
      const okRes = await handleAuthentication({ event: okEv, resolve });
      expect(okRes.status).toBe(200);
      expect(okEv.locals.user?._id).toBe("apikey:k4");
      expect(mocks.dbAuth.getApiKey).not.toHaveBeenCalled();

      // Cached website token hit + negative hit
      mocks.cacheIsNegativeHit.mockReturnValueOnce(true);
      const wtNegEv = createAuthEvent("/api/collections/posts", {
        headers: { Authorization: "Bearer missing-wt" },
      });
      await handleAuthentication({ event: wtNegEv, resolve });
      expect(wtNegEv.locals.user).toBeNull();

      mocks.cacheGetSync.mockReturnValueOnce({
        user: { _id: "token:wt-cached", permissions: ["collections:read"] },
        tenantId: "t-wt",
      });
      const wtHitEv = createAuthEvent("/api/collections/posts", {
        headers: { Authorization: "Bearer cached-wt" },
      });
      await handleAuthentication({ event: wtHitEv, resolve });
      expect(wtHitEv.locals.user?._id).toBe("token:wt-cached");
      expect(wtHitEv.locals.tenantId).toBe("t-wt");
    });

    it("accepts the documented x-api-key and x-website-token headers as Bearer equivalents (API-08)", async () => {
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const { full: key } = generateApiKey();

      // `x-api-key` alone must authenticate through the API-key lane.
      mocks.cacheGetSync.mockReturnValueOnce({
        user: {
          _id: "apikey:hdr",
          username: "HDR",
          permissions: ["collections:read"],
          scopes: ["read"],
        },
        tenantId: "t1",
        revoked: false,
      });
      const apiKeyEv = createAuthEvent("/api/collections/posts", {
        headers: { "x-api-key": key },
      });
      await handleAuthentication({ event: apiKeyEv, resolve });
      expect(apiKeyEv.locals.user?._id).toBe("apikey:hdr");

      // `x-website-token` alone must authenticate through the website-token lane
      // and mark the caller server-to-server (so the CSRF gate exempts it).
      mocks.cacheGetSync.mockReturnValueOnce({
        user: {
          _id: "token:hdr",
          permissions: ["graphql:read", "api:graphql"],
          isApiToken: true,
        },
        tenantId: "t1",
      });
      const wtEv = createAuthEvent("/api/graphql", {
        method: "POST",
        headers: { "x-website-token": "raw-website-token-value" },
      });
      await handleAuthentication({ event: wtEv, resolve });
      expect(wtEv.locals.user?._id).toBe("token:hdr");
      expect((wtEv.locals.user as { isApiToken?: boolean })?.isApiToken).toBe(true);
    });

    it("handles __turboAuth handoff, static bypass, setupState gate, warm turbo POST, upstream user reuse, and Policy.STRIP_COOKIES", async () => {
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      // __turboAuth === true handoff
      const turboEv = createAuthEvent("/api/collections/posts", {
        localsExtra: { __turboAuth: true, tenantId: "t1" },
      });
      expect((await handleAuthentication({ event: turboEv, resolve })).status).toBe(200);
      expect(turboEv.locals.dbAdapter).toBeDefined();

      // Static asset bypass
      const staticEv = createAuthEvent("/_app/immutable/app.js", {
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
      expect((await handleAuthentication({ event: staticEv, resolve })).status).toBe(200);

      // Incomplete setup state
      const setupEv = createAuthEvent("/setup", {
        localsExtra: { __setupState: "MISSING_CONFIG" },
      });
      await handleAuthentication({ event: setupEv, resolve });
      expect((setupEv.locals as unknown as Record<string, unknown>).__setupConfigExists).toBe(
        false,
      );

      // Warm turbo auth on POST (mutation path after CSRF)
      const adminUser = { _id: "u-post-turbo", email: "a@t.com", role: "admin" } as User;
      const roles = [
        { _id: "admin", name: "admin", isAdmin: true, permissions: [] },
      ] as unknown as Role[];
      setTurboAuthContext(
        "sess-post-turbo",
        adminUser,
        roles,
        "t1" as DatabaseId,
        undefined,
        undefined,
        {
          mfaPolicyKnown: true,
        },
      );
      const postTurboEv = createAuthEvent("/api/collections/posts", {
        method: "POST",
        sessionCookie: "sess-post-turbo",
      });
      await handleAuthentication({ event: postTurboEv, resolve });
      expect(postTurboEv.locals.user?._id).toBe("u-post-turbo");
      expect(postTurboEv.locals.session_id).toBe("sess-post-turbo");
      expect((postTurboEv.locals as unknown as Record<string, unknown>).__turboAuth).toBe(true);

      // Upstream pre-validated system user & regular user
      const sysEv = createAuthEvent("/api/testing", {
        localsExtra: { user: { _id: "system", role: "admin" } },
      });
      expect((await handleAuthentication({ event: sysEv, resolve })).status).toBe(200);

      const preUserEv = createAuthEvent("/dashboard", {
        sessionCookie: "sess-pre",
        localsExtra: { user: { _id: "u-pre", role: "editor" } },
      });
      await handleAuthentication({ event: preUserEv, resolve });
      expect(preUserEv.locals.session_id).toBe("sess-pre");
      expect(preUserEv.locals.permissions).toEqual([]);
      expect(preUserEv.locals.roles).toEqual(["editor"]);

      // Policy.STRIP_COOKIES ignores valid session cookie
      primeSessionMemoryCache("sess-stripped", adminUser, null);
      const stripEv = createAuthEvent("/dashboard", {
        sessionCookie: "sess-stripped",
        localsExtra: { policy: Policy.STRIP_COOKIES },
      });
      await handleAuthentication({ event: stripEv, resolve });
      expect(stripEv.locals.user).toBeNull();
    });

    it("rejects cross-tenant non-admin session with 403 FORBIDDEN_TENANT while allowing global admin across tenants", async () => {
      mocks.privateSettings.set("MULTI_TENANT", true);
      resetMultiTenantCache();

      const tenantAUser = {
        _id: "u-ta",
        email: "ta@test.com",
        role: "editor",
        tenantId: "tenant-a",
      } as User;
      primeSessionMemoryCache("sess-ta", tenantAUser, "tenant-b" as DatabaseId);
      clearTurboAuthCache();

      // API mismatch returns 403 JSON
      const apiMismatchEv = createAuthEvent("/api/collections/posts", {
        hostname: "tenant-b.example.com",
        sessionCookie: "sess-ta",
        headers: { "x-test-tenant-id": "tenant-b" },
      });
      const res = await handleAuthentication({
        event: apiMismatchEv,
        resolve: vi.fn(),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "FORBIDDEN_TENANT" });
      expect(apiMismatchEv.cookies.delete).toHaveBeenCalled();

      // Page mismatch converts AppError into SvelteKit error(403)
      primeSessionMemoryCache("sess-ta-page", tenantAUser, "tenant-b" as DatabaseId);
      clearTurboAuthCache();
      const pageMismatchEv = createAuthEvent("/dashboard", {
        hostname: "tenant-b.example.com",
        sessionCookie: "sess-ta-page",
        headers: { "x-test-tenant-id": "tenant-b" },
      });
      await expect(
        handleAuthentication({ event: pageMismatchEv, resolve: vi.fn() }),
      ).rejects.toMatchObject({ status: 403 });

      // Global admin (admin + null tenantId) is allowed on tenant-b
      const globalAdmin = {
        _id: "u-global-admin",
        email: "ga@test.com",
        role: "admin",
        isAdmin: true,
        tenantId: null,
      } as unknown as User;
      primeSessionMemoryCache("sess-ga", globalAdmin, "tenant-b" as DatabaseId);
      clearTurboAuthCache();
      const gaEv = createAuthEvent("/dashboard", {
        hostname: "tenant-b.example.com",
        sessionCookie: "sess-ga",
        headers: { "x-test-tenant-id": "tenant-b" },
      });
      const gaRes = await handleAuthentication({
        event: gaEv,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(gaRes.status).toBe(200);
      expect(gaEv.locals.user?._id).toBe("u-global-admin");
    });

    it("invalidates sessions via invalidateSessionCache, invalidateUserSessionCaches, and exposes session peeker", () => {
      const peeker = (
        globalThis as unknown as Record<symbol, (id: string, tenant?: string | null) => User | null>
      )[Symbol.for("svelty.session.peeker")];
      const user = { _id: "u-peek", email: "peek@test.com", role: "editor" } as User;

      primeSessionMemoryCache("sess-peek-1", user, "t1" as DatabaseId);
      primeSessionMemoryCache("sess-peek-2", user, "t2" as DatabaseId);
      expect(peeker("sess-peek-1", "t1")?._id).toBe("u-peek");
      expect(peeker("sess-peek-1", "t2")).toBeNull();

      // Targeted invalidation without tenantId scans suffix across namespaces
      invalidateSessionCache("sess-peek-1");
      expect(peeker("sess-peek-1", "t1")).toBeNull();

      // User-wide invalidation drops remaining session
      invalidateUserSessionCaches("u-peek");
      expect(peeker("sess-peek-2", "t2")).toBeNull();
    });
  });

  describe("Session validation, cache, idle, credential, risk, and tenant cases", () => {
    it("passes through public routes and cookie-less requests without a user", async () => {
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      for (const pathname of ["/login", "/api/system/health", "/dashboard"]) {
        const event = createAuthEvent(pathname);
        const response = await handleAuthentication({ event, resolve });
        expect(response.status, pathname).toBe(200);
        expect(event.locals.user, pathname).toBeNull();
      }
    });

    it("uses joined validateSession and reloads persisted AMR without the two-step fallback", async () => {
      const verifiedAt = "2026-12-01T10:00:00.000Z";
      mocks.dbAuth.validateSession = vi.fn().mockResolvedValue({
        success: true,
        data: { _id: "u-joined", email: "joined@test.com", role: "admin", tenantId: "t1" },
      });
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: {
          user_id: "u-joined",
          expiresAt: FUTURE_ISO,
          amr: ["pwd", "mfa"],
          mfaVerifiedAt: verifiedAt,
        },
      });
      const event = createAuthEvent("/dashboard", { sessionCookie: "joined-session" });

      await handleAuthentication({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });

      expect(mocks.dbAuth.validateSession).toHaveBeenCalledTimes(1);
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledWith("joined-session");
      expect(mocks.dbAuth.getUserById).not.toHaveBeenCalled();
      expect(event.locals.user?._id).toBe("u-joined");
      expect(event.locals.sessionAmr).toEqual(["pwd", "mfa"]);
      expect(event.locals.mfaVerifiedAt).toBe(verifiedAt);
    });

    it("keeps the cookie and skips two-step lookup when validateSession fails transiently", async () => {
      mocks.dbAuth.validateSession = vi.fn().mockResolvedValue({ success: false });
      const event = createAuthEvent("/dashboard", { sessionCookie: "transient-joined" });

      await handleAuthentication({
        event,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });

      expect(mocks.dbAuth.getSessionTokenData).not.toHaveBeenCalled();
      expect(mocks.dbAuth.getUserById).not.toHaveBeenCalled();
      expect(event.cookies.delete).not.toHaveBeenCalled();
      expect(event.locals.user).toBeNull();
    });

    it("coalesces concurrent cold session validations (single-flight)", async () => {
      let releaseDb!: (value: unknown) => void;
      const gate = new Promise((resolve) => {
        releaseDb = resolve;
      });
      mocks.dbAuth.getSessionTokenData = vi.fn(() => gate);
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: { _id: "u-cold", email: "cold@test.com", role: "editor" },
      });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      const evA = createAuthEvent("/dashboard", { sessionCookie: "cold-session" });
      const evB = createAuthEvent("/dashboard", { sessionCookie: "cold-session" });

      const pA = handleAuthentication({ event: evA, resolve });
      const pB = handleAuthentication({ event: evB, resolve });
      await vi.waitFor(() => {
        expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      });
      releaseDb({ success: true, data: { user_id: "u-cold", expiresAt: FUTURE_ISO } });
      await Promise.all([pA, pB]);

      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      expect(evA.locals.user?._id).toBe("u-cold");
      expect(evB.locals.user?._id).toBe("u-cold");
      expect(evB.cookies.delete).not.toHaveBeenCalled();
    });

    it("enforces and slides the warm LRU idle window from SESSION_IDLE_HOURS", async () => {
      mocks.privateSettings.set("SESSION_IDLE_HOURS", 12);
      mocks.dbAuth.getSessionTokenData.mockResolvedValue({
        success: true,
        data: { user_id: "u-idle", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValue({
        success: true,
        data: { _id: "u-idle", email: "idle@test.com", role: "editor" },
      });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      try {
        const idle1 = createAuthEvent("/dashboard", { sessionCookie: "idle-session" });
        await handleAuthentication({ event: idle1, resolve });
        expect(idle1.locals.user?._id).toBe("u-idle");

        vi.useFakeTimers();
        vi.advanceTimersByTime(13 * 60 * 60 * 1000);
        const idle2 = createAuthEvent("/dashboard", { sessionCookie: "idle-session" });
        await handleAuthentication({ event: idle2, resolve });
        expect(idle2.locals.user).toBeNull();
        expect(idle2.cookies.delete).toHaveBeenCalled();

        vi.useRealTimers();
        clearAllSessionCaches();
        clearTurboAuthCache();
        const active1 = createAuthEvent("/dashboard", { sessionCookie: "active-session" });
        await handleAuthentication({ event: active1, resolve });
        expect(active1.locals.user?._id).toBe("u-idle");

        vi.useFakeTimers();
        vi.advanceTimersByTime(10 * 60 * 60 * 1000);
        const active2 = createAuthEvent("/dashboard", { sessionCookie: "active-session" });
        await handleAuthentication({ event: active2, resolve });
        expect(active2.locals.user?._id).toBe("u-idle");
        expect(active2.cookies.delete).not.toHaveBeenCalled();

        vi.advanceTimersByTime(10 * 60 * 60 * 1000);
        const active3 = createAuthEvent("/dashboard", { sessionCookie: "active-session" });
        await handleAuthentication({ event: active3, resolve });
        expect(active3.locals.user?._id).toBe("u-idle");
      } finally {
        vi.useRealTimers();
        mocks.privateSettings.delete("SESSION_IDLE_HOURS");
        clearTurboAuthCache();
      }
    });

    it("revokes blocked users on warm LRU and DB revalidation paths", async () => {
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));
      primeSessionMemoryCache(
        "warm-blocked-session",
        { _id: "u-warm-blocked", email: "wb@test.com", role: "editor", blocked: true } as User,
        null,
      );
      clearTurboAuthCache();
      const warmEv = createAuthEvent("/dashboard", { sessionCookie: "warm-blocked-session" });
      await handleAuthentication({ event: warmEv, resolve });
      expect(warmEv.locals.user).toBeNull();
      expect(warmEv.cookies.delete).toHaveBeenCalled();

      clearAllSessionCaches();
      clearTurboAuthCache();
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-db-blocked", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: { _id: "u-db-blocked", email: "db@test.com", role: "editor", blocked: true },
      });
      const coldEv = createAuthEvent("/dashboard", { sessionCookie: "db-blocked-session" });
      await handleAuthentication({ event: coldEv, resolve });
      expect(coldEv.locals.user).toBeNull();
      expect(coldEv.cookies.delete).toHaveBeenCalled();
    });

    it("strips credential material from validated and warm-cached user snapshots", async () => {
      const userData = {
        _id: "u-cred",
        email: "cred@test.com",
        role: "admin",
        tenantId: "t1",
        password: "$argon2id$fake-hash",
        totpSecret: "encrypted-envelope",
        backupCodes: ["hashed-code-1"],
        resetToken: "reset-secret",
        googleRefreshToken: "refresh-secret",
        twoFactorTrustedDevices: ["fp-1"],
      };
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-cred", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({ success: true, data: userData });
      const resolve = vi.fn().mockResolvedValue(new Response("ok"));

      const first = createAuthEvent("/dashboard", { sessionCookie: "cred-session" });
      await handleAuthentication({ event: first, resolve });
      const u1 = first.locals.user as unknown as Record<string, unknown>;
      expect(u1.email).toBe("cred@test.com");
      expect(u1.role).toBe("admin");
      for (const field of [
        "password",
        "totpSecret",
        "backupCodes",
        "resetToken",
        "googleRefreshToken",
        "twoFactorTrustedDevices",
      ]) {
        expect(u1[field], field).toBeUndefined();
      }

      clearTurboAuthCache();
      const second = createAuthEvent("/dashboard", { sessionCookie: "cred-session" });
      await handleAuthentication({ event: second, resolve });
      expect(mocks.dbAuth.getUserById).toHaveBeenCalledTimes(1);
      expect(mocks.dbAuth.getSessionTokenData).toHaveBeenCalledTimes(1);
      const u2 = second.locals.user as unknown as Record<string, unknown>;
      expect(u2.email).toBe("cred@test.com");
      expect(u2.password).toBeUndefined();
    });

    it("steps up a changed user-agent session without signing out and stays allow when it matches", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      try {
        mocks.dbAuth.getSessionTokenData.mockResolvedValue({
          success: true,
          data: {
            user_id: "u-risk",
            expiresAt: FUTURE_ISO,
            ipAddress: "127.0.0.1",
            userAgent: "UA-Chrome/Stored",
          },
        });
        mocks.dbAuth.getUserById.mockResolvedValue({
          success: true,
          data: { _id: "u-risk", email: "risk@test.com", role: "editor" },
        });
        const resolve = vi.fn().mockResolvedValue(new Response("ok"));

        const changed = createAuthEvent("/dashboard", {
          sessionCookie: "drift-session",
          headers: { "user-agent": "UA-Firefox/New" },
        });
        await handleAuthentication({ event: changed, resolve });
        expect(changed.locals.user).not.toBeNull();
        expect(changed.locals.sessionRisk).toBe("step-up");
        expect(changed.cookies.delete).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Session context change"));

        clearAllSessionCaches();
        clearTurboAuthCache();
        warnSpy.mockClear();
        const matching = createAuthEvent("/dashboard", {
          sessionCookie: "match-session",
          headers: { "user-agent": "UA-Chrome/Stored" },
        });
        await handleAuthentication({ event: matching, resolve });
        expect(matching.locals.sessionRisk).toBe("allow");
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Session context change"));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("enforces tenant isolation for a pre-set request tenant and allows a global admin", async () => {
      mocks.privateSettings.set("MULTI_TENANT", false);
      resetMultiTenantCache();
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-tenant-a", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "u-tenant-a",
          email: "ta@test.com",
          role: "editor",
          tenantId: "tenant-a",
        },
      });
      const mismatch = createAuthEvent("/dashboard", {
        sessionCookie: "tenant-mismatch-session",
        localsExtra: { tenantId: "tenant-b" },
      });
      await expect(
        handleAuthentication({ event: mismatch, resolve: vi.fn() }),
      ).rejects.toMatchObject({ status: 403 });
      expect(mismatch.cookies.delete).toHaveBeenCalled();

      clearAllSessionCaches();
      clearTurboAuthCache();
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-global-admin", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "u-global-admin",
          email: "ga@test.com",
          role: "admin",
          isAdmin: true,
          tenantId: null,
        },
      });
      const globalAdmin = createAuthEvent("/dashboard", {
        sessionCookie: "global-admin-session",
        localsExtra: { tenantId: "tenant-b" },
      });
      const res = await handleAuthentication({
        event: globalAdmin,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(res.status).toBe(200);
      expect(globalAdmin.locals.user?._id).toBe("u-global-admin");
    });

    it("rejects non-admin users with tenantId: null accessing a tenant workspace (403)", async () => {
      clearAllSessionCaches();
      clearTurboAuthCache();
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: { user_id: "u-tenantless-editor", expiresAt: FUTURE_ISO },
      });
      mocks.dbAuth.getUserById.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "u-tenantless-editor",
          email: "ed@test.com",
          role: "editor",
          isAdmin: false,
          tenantId: null,
        },
      });
      const ev = createAuthEvent("/dashboard", {
        sessionCookie: "tenantless-editor-session",
        localsExtra: { tenantId: "tenant-b" },
      });
      await expect(handleAuthentication({ event: ev, resolve: vi.fn() })).rejects.toMatchObject({
        status: 403,
      });
      expect(ev.cookies.delete).toHaveBeenCalled();
    });

    it("fails closed on cached revoked website token (no DB fallthrough) and rejects revoked DB website token", async () => {
      // 1. Cached revoked website token -> must NOT call DB getByTokenHash
      mocks.cacheGetSync.mockReturnValueOnce({
        revoked: true,
        user: { _id: "token:1", permissions: ["content:read"] },
        tenantId: "t1",
      });
      const cachedEv = createAuthEvent("/api/content", {
        headers: { authorization: "Bearer wt-cached-revoked" },
        localsExtra: { tenantId: "t1" },
      });
      await handleAuthentication({
        event: cachedEv,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(cachedEv.locals.user).toBeFalsy();
      expect(mocks.dbWebsiteTokensGetByHash).not.toHaveBeenCalled();

      // 2. DB-fetched website token with revoked: true -> must NOT authenticate
      mocks.cacheGetSync.mockReturnValueOnce(null);
      mocks.dbWebsiteTokensGetByHash.mockResolvedValueOnce({
        success: true,
        data: {
          _id: "wt-db-revoked",
          name: "Revoked Token",
          permissions: ["content:read"],
          tenantId: "t1",
          revoked: true,
        },
      });
      const dbEv = createAuthEvent("/api/content", {
        headers: { authorization: "Bearer wt-db-revoked-secret" },
        localsExtra: { tenantId: "t1" },
      });
      await handleAuthentication({
        event: dbEv,
        resolve: vi.fn().mockResolvedValue(new Response("ok")),
      });
      expect(dbEv.locals.user).toBeFalsy();
    });

    it("enforces user revocation on cold-path validateSession using getSessionTokenData createdAt", async () => {
      clearAllSessionCaches();
      clearTurboAuthCache();
      const validateSession = vi.fn().mockResolvedValueOnce({
        success: true,
        data: {
          _id: "u-cold-revoked",
          email: "cold@test.com",
          role: "editor",
          tenantId: "t1",
        },
      });
      (mocks.dbAuth as Record<string, unknown>).validateSession = validateSession;
      mocks.dbAuth.getSessionTokenData.mockResolvedValueOnce({
        success: true,
        data: {
          user_id: "u-cold-revoked",
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: FUTURE_ISO,
          ipAddress: "10.0.0.1",
          userAgent: "OldUA/1.0",
        },
      });
      // Record a user revocation AFTER the session's createdAt
      revokeUserSessions("u-cold-revoked");

      try {
        const ev = createAuthEvent("/dashboard", {
          sessionCookie: "cold-revoked-session",
          localsExtra: { tenantId: "t1" },
        });
        await handleAuthentication({
          event: ev,
          resolve: vi.fn().mockResolvedValue(new Response("ok")),
        });
        expect(validateSession).toHaveBeenCalledWith("cold-revoked-session", { tenantId: "t1" });
        expect(ev.locals.user).toBeFalsy();
      } finally {
        delete (mocks.dbAuth as Record<string, unknown>).validateSession;
      }
    });
  });
});
