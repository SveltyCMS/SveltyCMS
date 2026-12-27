/**
 * @file tests/unit/hooks/system-state-redirects-rate-limit-deep.test.ts
 * @description Deep behavioral unit tests for `handle-system-state`, `handle-redirects`,
 * `handle-turbo-get`, and `handle-rate-limit`.
 *
 * Features:
 * - handleSystemState: fast-path & slow-path setup gating, awaitInitOrThrow failure & timeout,
 *   self-healing re-init, RECOVERY/INITIALIZING/MAINTENANCE/FAILED/SETUP/DEGRADED transitions,
 *   isTrustedHost (localhost/IPv6/demo/ORIGIN/malformed ORIGIN), SKIP_GATEKEEPER, !isSystemReady 503
 * - handleRedirects: flush404Logs (upsertNative, findOne+update, insert, delta-safe concurrent hits,
 *   retry on error, MAX_LOG_BUFFER_SIZE immediate flush), 301/302/307/308, self-redirect loop guard,
 *   protocol-relative open-redirect guard, stampede coalescing, L2 cache fallback, DB error resilience
 * - handleTurboGet: LRU eviction & promotion (>4000 / 5000 cap), maxExpiresAt cap, security stamp &
 *   tenant/user revocation, STRIP_COOKIES policy, GraphQL GET cache key, stale-while-revalidate STALE
 *   header, FastHeaders (.values/.append array), pre-compressed variants, HEAD/OPTIONS, template eviction
 * - handleRateLimit & RateLimiter: peekSessionUserSync, resolveAdaptiveUserTier (HTTP vs HTTPS __Host-),
 *   production/commerce ceiling math, IPUA & cookie rules, all parseRateTuple units, token-bucket refill
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent } from "@sveltejs/kit";

const ctrl = vi.hoisted(() => ({
  // DB & system-state controls
  dbInitPromise: Promise.resolve() as Promise<void>,
  dbConnected: true,
  dbInstance: null as Record<string, unknown> | null,
  peekSetupState: null as string | null,
  getSetupState: "COMPLETE" as string,
  systemReadyOverride: null as boolean | null,
  isStaticFlag: false,
  isBootstrapFlag: false,
  // Redirects & cache controls
  cacheGetSync: null as unknown,
  cacheGet: null as unknown,
  cacheSet: vi.fn(async () => undefined),
  cacheClearByPattern: vi.fn(async () => undefined),
  tenantFromHostname: null as string | null,
  multiTenant: false,
  contentSystemInitError: false,
  contentCollection: null as unknown,
  // Rate limit controls
  pressureScale: 1,
  rejectMutations: false,
  metricsRecord: vi.fn(),
  metricsSecurityViolation: vi.fn(),
}));

vi.mock("@src/databases/db", () => ({
  get dbInitPromise() {
    return ctrl.dbInitPromise;
  },
  getDb: vi.fn(() => ctrl.dbInstance),
  isDbConnected: vi.fn(() => ctrl.dbConnected),
}));

vi.mock("@utils/server/setup-check", () => ({
  SetupState: {
    COMPLETE: "COMPLETE",
    IDLE: "IDLE",
    SETUP: "SETUP",
    MAINTENANCE: "MAINTENANCE",
    FAILED: "FAILED",
    MISSING_CONFIG: "MISSING_CONFIG",
  },
  peekSetupState: vi.fn(() => ctrl.peekSetupState),
  getSetupState: vi.fn(async () => ctrl.getSetupState),
}));

vi.mock("@src/services/observability/metrics-service", () => ({
  metricsService: {
    recordMetric: ctrl.metricsRecord,
    incrementSecurityViolations: ctrl.metricsSecurityViolation,
  },
}));

vi.mock("@src/stores/system/state.svelte.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/stores/system/state.svelte.ts")>();
  return {
    ...actual,
    isSystemReady: () =>
      ctrl.systemReadyOverride !== null ? ctrl.systemReadyOverride : actual.isSystemReady(),
  };
});

vi.mock("@utils/hook-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/hook-utils")>();
  return {
    ...actual,
    IS_TEST_MODE: false,
    getClientIp: (event: RequestEvent) => event.getClientAddress(),
    getRequestFlags: (locals: Record<string, unknown>) => {
      const base = actual.getRequestFlags(locals as never);
      return {
        ...base,
        isStatic: ctrl.isStaticFlag || base.isStatic,
        isBootstrap: ctrl.isBootstrapFlag || base.isBootstrap,
      };
    },
  };
});

vi.mock("@src/databases/cache/cache-service", () => ({
  cacheService: {
    getSync: vi.fn(() => ctrl.cacheGetSync),
    get: vi.fn(async () => ctrl.cacheGet),
    set: ctrl.cacheSet,
    clearByPattern: ctrl.cacheClearByPattern,
    getCollectionEpoch: vi.fn(() => 0),
  },
}));

vi.mock("@utils/tenant", () => ({
  getTenantIdFromHostname: vi.fn(() => ctrl.tenantFromHostname),
}));

vi.mock("@utils/tenant-isolation.server", () => ({
  isMultiTenantEnabled: vi.fn(() => ctrl.multiTenant),
  resetMultiTenantCache: vi.fn(),
}));

vi.mock("@src/paraglide/runtime", () => ({
  locales: ["en", "de"],
}));

vi.mock("@src/content/index.server", () => ({
  contentSystem: {
    initialize: vi.fn(async () => {
      if (ctrl.contentSystemInitError) throw new Error("content init failed");
    }),
    getCollection: vi.fn(() => ctrl.contentCollection),
  },
}));

vi.mock("@utils/rate-limit/redis-client", () => ({
  RedisRateLimitStore: class {
    isAvailable() {
      return false;
    }
    async connect() {}
    async close() {}
    async resetBuckets() {}
    async checkAndConsume() {
      throw new Error("redis disabled");
    }
    getStatus() {
      return "unavailable";
    }
  },
}));

vi.mock("@utils/rate-limit/system-pressure", () => ({
  getPressureScale: vi.fn(() => ctrl.pressureScale),
  shouldRejectMutations: vi.fn(() => ctrl.rejectMutations),
  startPressureMonitor: vi.fn(),
  getPressureScore: vi.fn(() => 0),
  describePressure: vi.fn(() => "off"),
  hostLoadScore: vi.fn(() => null),
  stopPressureMonitor: vi.fn(),
}));

import { handleSystemState, resetInitializationState } from "@src/hooks/handle-system-state";
import { handleRedirects } from "@src/hooks/handle-redirects";
import { invalidateRedirectCache } from "@src/services/cache/redirect-cache.server";
import {
  bumpSecurityStamp,
  clearTurboAuthCache,
  getSecurityStamp,
  getTurboAuthContext,
  invalidateTurboAuthContext,
  invalidateTurboAuthForTenant,
  invalidateTurboAuthForUser,
  rememberTurboSessionSurface,
  setTurboAuthContext,
  turboAuthCache,
} from "@src/databases/auth/turbo-auth-cache";
import {
  createFastHeaders,
  handleTurboGet,
  serveTurboCacheEntry,
} from "@src/hooks/handle-turbo-get";
import {
  handleRateLimit,
  peekSessionUserSync,
  resetRateLimitBuckets,
  resolveAdaptiveUserTier,
} from "@src/hooks/handle-rate-limit";
import { RateLimiter } from "@utils/rate-limit/rate-limiter";
import {
  resetSystemState,
  setSystemState,
  updateServiceHealth,
  type ServiceName,
} from "@src/stores/system/state.svelte.ts";
import { Policy } from "@src/hooks/policy";
import {
  buildGraphQLResponseCacheKey,
  buildUserResponseCacheKey,
  generateContentEtag,
  responseCache,
} from "@src/services/cache/response-cache";
import { PERMISSION_BITS, getRoleBitsetVersion } from "@src/databases/auth/permission-bitmask";
import { SESSION_COOKIE_NAME } from "@src/databases/auth/constants";
import { createMockEvent } from "./hooks-fixtures";

const REDIRECT_TIMER_KEY = Symbol.for("svelty.redirects.timer");
const SESSION_PEEKER_KEY = Symbol.for("svelty.session.peeker");

function seedHealthyServices(): void {
  resetSystemState();
  const services: ServiceName[] = [
    "database",
    "auth",
    "cache",
    "contentSystem",
    "themeManager",
    "widgets",
  ];
  for (const s of services) {
    updateServiceHealth(s, "healthy", "test");
  }
}

function clearRedirectTimer(): void {
  const g = globalThis as Record<symbol, unknown>;
  const timer = g[REDIRECT_TIMER_KEY] as ReturnType<typeof setTimeout> | null | undefined;
  if (timer) {
    clearTimeout(timer);
    g[REDIRECT_TIMER_KEY] = null;
  }
}

describe("handleSystemState deep transitions, init flights, and host gating", () => {
  const resolve = vi.fn(async () => new Response("OK", { status: 200 }));

  beforeEach(() => {
    vi.clearAllMocks();
    resetInitializationState();
    seedHealthyServices();
    ctrl.dbInitPromise = Promise.resolve();
    ctrl.peekSetupState = null;
    ctrl.getSetupState = "COMPLETE";
    ctrl.systemReadyOverride = null;
    ctrl.isStaticFlag = false;
    ctrl.isBootstrapFlag = false;
    delete process.env.TEST_MODE;
    delete process.env.SKIP_GATEKEEPER;
    delete process.env.SVELTYCMS_DEMO;
    delete process.env.ORIGIN;
    delete process.env.HOST_DEV;
    delete process.env.HOST_PROD;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetInitializationState();
    delete process.env.TEST_MODE;
    delete process.env.SKIP_GATEKEEPER;
    delete process.env.SVELTYCMS_DEMO;
    delete process.env.ORIGIN;
    delete process.env.HOST_DEV;
    delete process.env.HOST_PROD;
  });

  it("bypasses static assets and respects TEST_MODE + SKIP_GATEKEEPER", async () => {
    ctrl.isStaticFlag = true;
    setSystemState("FAILED");
    const staticRes = await handleSystemState({
      event: createMockEvent("/_app/chunk.js"),
      resolve,
    });
    expect(staticRes.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);

    ctrl.isStaticFlag = false;
    process.env.TEST_MODE = "true";
    process.env.SKIP_GATEKEEPER = "true";
    const skipRes1 = await handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    const skipRes2 = await handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    expect(skipRes1.status).toBe(200);
    expect(skipRes2.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("enforces fast-path setup gating when peekSetupState is COMPLETE and system is READY", async () => {
    ctrl.peekSetupState = "COMPLETE";
    setSystemState("READY");

    const pageRedirect = await handleSystemState({
      event: createMockEvent("/setup/database"),
      resolve,
    });
    expect(pageRedirect.status).toBe(302);
    expect(pageRedirect.headers.get("Location")).toBe("/login");

    expect(() =>
      handleSystemState({
        event: createMockEvent("/api/setup/complete"),
        resolve,
      }),
    ).toThrow(/Setup already complete/);

    const okRes = await handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    expect(okRes.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("handles slow-path setup gating, root redirect in SETUP/READY, and isTrustedHost variants", async () => {
    ctrl.peekSetupState = null;
    ctrl.getSetupState = "COMPLETE";
    setSystemState("MAINTENANCE");

    // Slow path /api/setup returns 403 JSON envelope
    const apiSetup = await handleSystemState({
      event: createMockEvent("/api/setup/seed"),
      resolve,
    });
    expect(apiSetup.status).toBe(403);
    expect(await apiSetup.json()).toMatchObject({ code: "SETUP_ALREADY_COMPLETE" });

    // Slow path /setup redirects to /login
    const pageSetup = await handleSystemState({
      event: createMockEvent("/setup"),
      resolve,
    });
    expect(pageSetup.status).toBe(302);
    expect(pageSetup.headers.get("Location")).toBe("/login");

    // IPv6 loopback [::1] and 127.0.0.1 are always trusted
    const ipv6Event = createMockEvent("/login", { hostname: "[::1]:3000" });
    expect((await handleSystemState({ event: ipv6Event, resolve })).status).toBe(200);

    // SVELTYCMS_DEMO=true trusts any host
    process.env.HOST_DEV = "trusted.internal";
    process.env.HOST_PROD = "trusted.internal";
    process.env.SVELTYCMS_DEMO = "true";
    expect(
      (
        await handleSystemState({
          event: createMockEvent("/login", { hostname: "demo.any" }),
          resolve,
        })
      ).status,
    ).toBe(200);

    // ORIGIN matching trusts host; malformed ORIGIN falls through to HOST_DEV/HOST_PROD check
    delete process.env.SVELTYCMS_DEMO;
    process.env.ORIGIN = "https://cms.allowed.example";
    expect(
      (
        await handleSystemState({
          event: createMockEvent("/login", { hostname: "cms.allowed.example" }),
          resolve,
        })
      ).status,
    ).toBe(200);

    process.env.ORIGIN = "not-a-valid-url";
    const untrustedApi = await handleSystemState({
      event: createMockEvent("/api/auth/login", { hostname: "evil.attacker" }),
      resolve,
    });
    expect(untrustedApi.status).toBe(403);
    expect(await untrustedApi.json()).toMatchObject({ code: "UNTRUSTED_HOST" });
    expect(ctrl.metricsSecurityViolation).toHaveBeenCalled();

    // Incomplete setup on root `/` in READY state redirects to `/setup`
    ctrl.getSetupState = "SETUP";
    setSystemState("READY");
    const rootRedirect = await handleSystemState({
      event: createMockEvent("/"),
      resolve,
    });
    expect(rootRedirect.status).toBe(302);
    expect(rootRedirect.headers.get("Location")).toBe("/setup");
  });

  it("handles IDLE boot flight, failure rethrow, self-healing retry, RECOVERY/SETUP+complete, and !isSystemReady", async () => {
    ctrl.peekSetupState = null;
    ctrl.getSetupState = "COMPLETE";

    // 1. IDLE + setupComplete on bootstrap non-data route backgrounds init without blocking
    setSystemState("IDLE");
    const loginRes = await handleSystemState({
      event: createMockEvent("/login"),
      resolve,
    });
    expect(loginRes.status).toBe(200);

    // 2. Failed boot flight rejects API request with 500 JSON (fail-closed)
    resetInitializationState();
    setSystemState("IDLE");
    const failingInit = Promise.reject(new Error("DB boot exploded"));
    failingInit.catch(() => undefined);
    ctrl.dbInitPromise = failingInit;

    const failedApiRes = await handleSystemState({
      event: createMockEvent("/api/collections/posts"),
      resolve,
    });
    expect(failedApiRes.status).toBe(500);
    expect(ctrl.metricsRecord).toHaveBeenCalledWith("system:init:timeout", 1);

    // 3. Self-healing: next request in IDLE + setupComplete retries when dbInitPromise recovers
    ctrl.dbInitPromise = Promise.resolve();
    const healedRes = await handleSystemState({
      event: createMockEvent("/api/collections/posts"),
      resolve,
    });
    expect(healedRes.status).toBe(200);

    // 4. RECOVERY state waits for init then bypasses stuck-RECOVERY gate
    resetInitializationState();
    setSystemState("RECOVERY");
    const recoveryRes = await handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    expect(recoveryRes.status).toBe(200);

    // 5. SETUP state when setup is actually COMPLETE waits for init and proceeds
    resetInitializationState();
    setSystemState("SETUP");
    const setupCompleteRes = await handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    expect(setupCompleteRes.status).toBe(200);

    // 6. !isSystemReady() when overallState is WARMING returns 503 SYSTEM_STARTING_UP
    setSystemState("WARMING");
    ctrl.systemReadyOverride = false;
    const startingApiRes = await handleSystemState({
      event: createMockEvent("/api/collections/posts"),
      resolve,
    });
    expect(startingApiRes.status).toBe(503);
    expect(await startingApiRes.json()).toMatchObject({ code: "SYSTEM_STARTING_UP" });

    // Page route throws SvelteKit 503 error
    await expect(
      handleSystemState({ event: createMockEvent("/dashboard"), resolve }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("handles bounded timeout in awaitInitOrThrow when dbInitPromise hangs", async () => {
    vi.useFakeTimers();
    resetInitializationState();
    setSystemState("IDLE");
    ctrl.peekSetupState = null;
    ctrl.getSetupState = "COMPLETE";
    // Never-resolving promise triggers the 10s awaitInitOrThrow timeout race
    ctrl.dbInitPromise = new Promise<void>(() => {});

    const pending = handleSystemState({
      event: createMockEvent("/dashboard"),
      resolve,
    });
    // handleSystemStateSlow performs 3 bounded 10s awaitInitOrThrow waits (initial flight, needsWait, IDLE self-heal)
    await vi.advanceTimersByTimeAsync(10_500);
    await vi.advanceTimersByTimeAsync(10_500);
    await vi.advanceTimersByTimeAsync(10_500);
    const res = await pending;
    expect(res.status).toBe(200);
  });
});

describe("handleRedirects deep behavioral coverage (404 flush, loop/open-redirect guards, coalescing)", () => {
  const resolve = vi.fn(async () => new Response("OK", { status: 200 }));
  const findMany = vi.fn();
  const findOne = vi.fn();
  const update = vi.fn();
  const insert = vi.fn();
  const upsertNative = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    clearRedirectTimer();
    ctrl.isStaticFlag = false;
    ctrl.dbConnected = true;
    ctrl.systemReadyOverride = true;
    ctrl.cacheGetSync = null;
    ctrl.cacheGet = null;
    ctrl.tenantFromHostname = null;
    ctrl.contentSystemInitError = false;
    ctrl.contentCollection = null;
    findMany.mockReset().mockResolvedValue({ success: true, data: [] });
    findOne.mockReset().mockResolvedValue({ success: true, data: null });
    update.mockReset().mockResolvedValue({ success: true });
    insert.mockReset().mockResolvedValue({ success: true });
    upsertNative.mockReset().mockResolvedValue({ success: true });
    ctrl.dbInstance = {
      crud: { findMany, findOne, update, insert },
      upsertNative,
    };
    invalidateRedirectCache("global");
    invalidateRedirectCache("t1");
  });

  afterEach(() => {
    clearRedirectTimer();
    vi.useRealTimers();
    ctrl.systemReadyOverride = null;
  });

  it("preserves 302/307/308 redirect status codes, blocks protocol-relative foreign targets, and ignores self-redirects", async () => {
    for (const status of [301, 302, 307, 308]) {
      ctrl.cacheGetSync = { target: `/dest-${status}`, type: status };
      const res = await handleRedirects({
        event: createMockEvent(`/src-${status}`),
        resolve,
      });
      expect(res.status).toBe(status);
      expect(res.headers.get("location")).toBe(`/dest-${status}`);
    }

    // Protocol-relative same-origin allowed
    ctrl.cacheGetSync = { target: "//localhost/same-origin", type: 302 };
    const sameProto = await handleRedirects({
      event: createMockEvent("/proto-ok", { hostname: "localhost" }),
      resolve,
    });
    expect(sameProto.status).toBe(302);
    expect(sameProto.headers.get("location")).toBe("//localhost/same-origin");

    // Protocol-relative foreign origin blocked -> 404
    ctrl.cacheGetSync = { target: "//evil.example/steal", type: 302 };
    const evilProto = await handleRedirects({
      event: createMockEvent("/proto-evil", { hostname: "localhost" }),
      resolve,
    });
    expect(evilProto.status).toBe(404);

    // Malformed absolute target blocked -> 404
    ctrl.cacheGetSync = { target: "https://[malformed", type: 301 };
    const badUrl = await handleRedirects({
      event: createMockEvent("/bad-target"),
      resolve,
    });
    expect(badUrl.status).toBe(404);

    // Self-redirect loop prevention (using .to alias + trailing slash normalization)
    ctrl.cacheGetSync = { to: "/loop-path/", type: 301 };
    const loopRes = await handleRedirects({
      event: createMockEvent("/loop-path"),
      resolve,
    });
    expect(loopRes.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent DB lookups, falls back to L2 cache, and degrades safely on DB/content errors", async () => {
    // 1. L2 async cache hit when L1 getSync misses
    ctrl.cacheGetSync = null;
    ctrl.cacheGet = { target: "/from-l2", type: 307 };
    const l2Res = await handleRedirects({
      event: createMockEvent("/l2-hit"),
      resolve,
    });
    expect(l2Res.status).toBe(307);
    expect(l2Res.headers.get("location")).toBe("/from-l2");
    expect(findMany).not.toHaveBeenCalled();

    // 2. Stampede coalescing: two concurrent requests trigger only one exact findMany query
    ctrl.cacheGet = null;
    let releaseDb!: () => void;
    let signalLookup!: () => void;
    const lookupStarted = new Promise<void>((resolveStarted) => {
      signalLookup = resolveStarted;
    });
    findMany.mockImplementationOnce(
      () =>
        new Promise((r) => {
          releaseDb = () =>
            r({ success: true, data: [{ source: "/hot", target: "/hot-dest", type: 308 }] });
          signalLookup();
        }),
    );
    const p1 = handleRedirects({ event: createMockEvent("/hot", { tenantId: "t-coal" }), resolve });
    const p2 = handleRedirects({ event: createMockEvent("/hot", { tenantId: "t-coal" }), resolve });
    await lookupStarted;
    releaseDb();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(308);
    expect(r2.status).toBe(308);
    expect(findMany).toHaveBeenCalledTimes(1);

    // 3. DB errors on exact & regex lookups degrade gracefully to resolve()
    findMany.mockRejectedValue(new Error("DB query timeout"));
    const errRes = await handleRedirects({
      event: createMockEvent("/db-err-path", { tenantId: "t-err" }),
      resolve,
    });
    expect(errRes.status).toBe(200);

    // 4. contentSystem.initialize error on locale-prefixed route degrades gracefully
    findMany.mockResolvedValue({ success: true, data: [] });
    ctrl.contentSystemInitError = true;
    const locEvent = createMockEvent("/en/articles", { tenantId: "t-loc" });
    (locEvent as unknown as { route: unknown }).route = null;
    const locRes = await handleRedirects({ event: locEvent, resolve });
    expect(locRes.status).toBe(200);
  });

  it("flushes buffered 404 logs via upsertNative, crud update/insert fallback, delta subtraction, and error retry", async () => {
    vi.useFakeTimers();

    // 1. upsertNative path with repeated hits aggregated
    const evA = createMockEvent("/missing-a", { tenantId: "t-404" });
    (evA as unknown as { route: unknown }).route = null;
    await handleRedirects({ event: evA, resolve });
    await handleRedirects({ event: evA, resolve });

    await vi.advanceTimersByTimeAsync(10_500);
    expect(upsertNative).toHaveBeenCalledWith(
      "404_logs",
      expect.objectContaining({ path: "/missing-a", tenantId: "t-404", hits: 2 }),
      ["path", "tenantId"],
    );

    // 2. Fallback CRUD path: existing row -> update; missing row -> insert
    ctrl.dbInstance = { crud: { findMany, findOne, update, insert } };
    findOne
      .mockResolvedValueOnce({ success: true, data: { _id: "log-1", hits: 5 } })
      .mockResolvedValueOnce({ success: true, data: null });

    const evB = createMockEvent("/missing-existing", { tenantId: "t-404" });
    (evB as unknown as { route: unknown }).route = null;
    const evC = createMockEvent("/missing-new", { tenantId: "t-404" });
    (evC as unknown as { route: unknown }).route = null;
    await handleRedirects({ event: evB, resolve });
    await handleRedirects({ event: evC, resolve });

    await vi.advanceTimersByTimeAsync(10_500);
    expect(update).toHaveBeenCalledWith("404_logs", "log-1", expect.objectContaining({ hits: 6 }), {
      tenantId: "t-404",
    });
    expect(insert).toHaveBeenCalledWith(
      "404_logs",
      expect.objectContaining({ path: "/missing-new", tenantId: "t-404", hits: 1 }),
      { tenantId: "t-404" },
    );

    // 3. Error during flush retains buffer and retries on next flush
    ctrl.dbInstance = { crud: { findMany, findOne, update, insert }, upsertNative };
    upsertNative.mockReset();
    upsertNative.mockRejectedValueOnce(new Error("transient write failure"));
    upsertNative.mockResolvedValueOnce({ success: true });

    const evRetry = createMockEvent("/missing-retry", { tenantId: "t-404" });
    (evRetry as unknown as { route: unknown }).route = null;
    await handleRedirects({ event: evRetry, resolve });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(upsertNative).toHaveBeenCalledTimes(1);

    // Trigger another 404 to reschedule flush -> must flush accumulated hits (1 retained + 1 new = 2)
    await handleRedirects({ event: evRetry, resolve });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(upsertNative).toHaveBeenCalledTimes(2);
    expect(upsertNative).toHaveBeenLastCalledWith(
      "404_logs",
      expect.objectContaining({ path: "/missing-retry", hits: 2 }),
      ["path", "tenantId"],
    );
  });
});

describe("handleTurboGet deep behavioral coverage (LRU, revocation, GraphQL, compression, FastHeaders)", () => {
  const resolve = vi.fn(async () => new Response("downstream", { status: 200 }));

  beforeEach(async () => {
    vi.clearAllMocks();
    clearTurboAuthCache();
    await responseCache.clearLocal();
    ctrl.isStaticFlag = false;
    ctrl.isBootstrapFlag = false;
    ctrl.multiTenant = false;
  });

  afterEach(() => {
    clearTurboAuthCache();
    vi.useRealTimers();
  });

  it("tracks security stamps, absolute maxExpiresAt cap, user/tenant invalidation, and LRU cap eviction", () => {
    vi.useFakeTimers();
    const start = new Date("2026-11-28T12:00:00Z").getTime();
    vi.setSystemTime(start);

    expect(getSecurityStamp(null)).toBe(0);
    expect(bumpSecurityStamp(undefined)).toBe(0);
    expect(bumpSecurityStamp("u-stamp")).toBe(1);
    expect(getSecurityStamp("u-stamp")).toBe(1);

    setTurboAuthContext("s1", { _id: "u-stamp", role: "admin" } as never, [], "t-a" as never);
    rememberTurboSessionSurface("missing-sess", "1.1.1.1", "UA"); // no-op
    rememberTurboSessionSurface("s1", "1.1.1.1", "UA-1");
    expect(getTurboAuthContext("s1")?.boundIp).toBe("1.1.1.1");

    // Re-setting s1 preserves issuedAtMs & bound surface
    vi.advanceTimersByTime(10_000);
    setTurboAuthContext("s1", { _id: "u-stamp", role: "admin" } as never, [], "t-a" as never);
    expect(getTurboAuthContext("s1")?.issuedAtMs).toBe(start);
    expect(getTurboAuthContext("s1")?.boundUserAgent).toBe("UA-1");

    // Exceeding absolute 15m maxExpiresAt invalidates even after refresh
    vi.advanceTimersByTime(16 * 60_000);
    expect(getTurboAuthContext("s1")).toBeNull();

    // invalidateTurboAuthContext / ForUser / ForTenant
    setTurboAuthContext("s2", { _id: "u-2", role: "admin" } as never, [], "t-b" as never);
    invalidateTurboAuthContext("s2");
    expect(getTurboAuthContext("s2")).toBeNull();

    setTurboAuthContext("s3", { _id: "u-3", role: "admin" } as never, [], "t-b" as never);
    invalidateTurboAuthForUser("u-3");
    expect(getTurboAuthContext("s3")).toBeNull();

    setTurboAuthContext("s4", { _id: "u-4", role: "admin" } as never, [], "t-tenant" as never);
    invalidateTurboAuthForTenant(""); // no-op
    expect(getTurboAuthContext("s4")).not.toBeNull();
    invalidateTurboAuthForTenant("t-tenant");
    expect(getTurboAuthContext("s4")).toBeNull();

    // LRU promotion (> 80% of 5000) and oldest eviction (> 5000)
    clearTurboAuthCache();
    const user = { _id: "u-lru", role: "admin" } as never;
    for (let i = 0; i < 5000; i++) {
      setTurboAuthContext(`lru-${i}`, user, [], null);
    }
    expect(turboAuthCache.size).toBe(5000);
    // Access lru-0 so it gets promoted to most-recently-used; lru-1 becomes oldest
    expect(getTurboAuthContext("lru-0")).not.toBeNull();
    setTurboAuthContext("lru-5000", user, [], null);
    expect(turboAuthCache.size).toBe(5000);
    expect(turboAuthCache.has("lru-0")).toBe(true);
    expect(turboAuthCache.has("lru-1")).toBe(false);
    expect(turboAuthCache.has("lru-5000")).toBe(true);
  });

  it("enforces STRIP_COOKIES, non-admin role/bitmask/staleness checks, multi-tenant gate, and GraphQL GET cache key", async () => {
    const admin = { _id: "adm-1", role: "admin", isAdmin: true };
    setTurboAuthContext("s-adm", admin as never, [], "t1" as never);

    // 1. Policy.STRIP_COOKIES falls through
    const stripEv = createMockEvent("/api/collections/posts", { sessionCookie: "s-adm" });
    (stripEv.locals as unknown as { policy: number }).policy = Policy.STRIP_COOKIES;
    await handleTurboGet({ event: stripEv, resolve });
    expect(resolve).toHaveBeenCalledTimes(1);

    // 2. Non-admin with empty roles falls through
    setTurboAuthContext(
      "s-empty-roles",
      { _id: "ed-1", role: "editor" } as never,
      [],
      "t1" as never,
    );
    await handleTurboGet({
      event: createMockEvent("/api/collections/posts", { sessionCookie: "s-empty-roles" }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(2);

    // 3. Non-admin with stale permRev falls through
    const role = {
      _id: "editor",
      name: "Editor",
      isAdmin: false,
      permissions: ["collections:read"],
    };
    setTurboAuthContext(
      "s-stale",
      { _id: "ed-2", role: "editor" } as never,
      [role] as never,
      "t1" as never,
      PERMISSION_BITS["collections:read"],
      getRoleBitsetVersion() + 99,
    );
    await handleTurboGet({
      event: createMockEvent("/api/collections/posts", { sessionCookie: "s-stale" }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(3);

    // 4. Non-admin lacking permission falls through; with permission serves TURBO-HIT
    const noPermRole = { _id: "viewer", name: "Viewer", isAdmin: false, permissions: [] };
    setTurboAuthContext(
      "s-denied",
      { _id: "vw-1", role: "viewer" } as never,
      [noPermRole] as never,
      "t1" as never,
      0n,
      getRoleBitsetVersion(),
    );
    await handleTurboGet({
      event: createMockEvent("/api/dashboard/stats", { sessionCookie: "s-denied" }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(4);

    // Non-admin with system:dashboard role grant hits cache on /api/dashboard/stats
    const dashRole = {
      _id: "viewer",
      name: "Viewer",
      isAdmin: false,
      permissions: ["system:dashboard"],
    };
    setTurboAuthContext(
      "s-dash",
      { _id: "vw-2", role: "viewer" } as never,
      [dashRole] as never,
      "t1" as never,
      0n,
      getRoleBitsetVersion(),
    );
    const dashBody = JSON.stringify({ widgets: 3 });
    const dashKey = buildUserResponseCacheKey("/api/dashboard/stats", "", "vw-2", {
      role: "viewer",
      permRev: getRoleBitsetVersion(),
    });
    responseCache.set(
      dashKey,
      { body: dashBody, etag: generateContentEtag(dashBody) },
      60_000,
      "t1",
    );
    const dashRes = await handleTurboGet({
      event: createMockEvent("/api/dashboard/stats", { sessionCookie: "s-dash", tenantId: "t1" }),
      resolve,
    });
    expect(dashRes.status).toBe(200);
    expect(dashRes.headers.get("X-Cache")).toBe("TURBO-HIT");

    // 5. GraphQL GET builds GraphQL cache key and serves TURBO-HIT
    const gqlBody = JSON.stringify({ data: { posts: [] } });
    const gqlKey = buildGraphQLResponseCacheKey(
      "{ posts { id } }",
      "{}",
      "published",
      "adm-1",
      undefined,
      "t1",
      { role: "admin", permRev: getRoleBitsetVersion() },
    );
    responseCache.set(gqlKey, { body: gqlBody, etag: generateContentEtag(gqlBody) }, 60_000, "t1");
    const gqlRes = await handleTurboGet({
      event: createMockEvent(
        "/api/graphql?query=%7B%20posts%20%7B%20id%20%7D%20%7D&variables=%7B%7D&publicationFilter=published",
        { sessionCookie: "s-adm", tenantId: "t1" },
      ),
      resolve,
    });
    expect(gqlRes.status).toBe(200);
    expect(gqlRes.headers.get("X-Cache")).toBe("TURBO-HIT");
    expect(await gqlRes.text()).toBe(gqlBody);

    // 6. Multi-tenant enabled with null tenant falls through
    ctrl.multiTenant = true;
    setTurboAuthContext("s-mt-null", admin as never, [], null);
    await handleTurboGet({
      event: createMockEvent("/api/collections/posts", {
        sessionCookie: "s-mt-null",
        tenantId: "",
      }),
      resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(5);
  });

  it("exercises FastHeaders (.values, triple append), compressed/HEAD/OPTIONS/stale serveTurboCacheEntry", () => {
    const facade = createFastHeaders({ "x-a": "1" });
    facade.append("x-a", "2");
    facade.append("x-a", "3");
    expect(facade.get("x-a")).toBe("1, 2, 3");
    expect([...facade.values()]).toEqual(["1, 2, 3"]);

    const bigBody = JSON.stringify({ payload: "x".repeat(2048) });
    const fakeGzip = new Uint8Array(64);

    // Fast-lane compressed + stale + HEAD
    const url = new URL("https://cms.example.test/api/media/list");
    const fastCompressed = serveTurboCacheEntry(
      {
        request: new Request(url, { headers: { "accept-encoding": "gzip" } }),
        url,
        locals: { __isFastLane: true },
      },
      {
        body: bigBody,
        etag: '"e-big"',
        stale: true,
        compressed: { gzip: fakeGzip },
      } as never,
      { enabled: true, windowMs: 5000, source: "setting" },
    );
    expect(fastCompressed.status).toBe(200);
    expect(fastCompressed.headers.get("x-cache")).toBe("STALE");
    expect(fastCompressed.headers.get("x-cache-stale")).toBeTruthy();
    expect(fastCompressed.headers.get("content-encoding")).toBe("gzip");

    const fastHead = serveTurboCacheEntry(
      {
        request: new Request(url, { method: "HEAD" }),
        url,
        locals: { __isFastLane: true },
      },
      { body: bigBody } as never,
    );
    expect(fastHead.status).toBe(200);
    expect(fastHead.headers.get("content-length")).toBe("0");

    // Standard Response compressed + stale + weak ETag 304 + OPTIONS
    const stdCompressed = serveTurboCacheEntry(
      {
        request: new Request(url, { headers: { "accept-encoding": "gzip" } }),
        url,
      },
      {
        body: bigBody,
        etag: '"e-std"',
        stale: true,
        compressed: { gzip: fakeGzip },
      } as never,
      { enabled: true, windowMs: 5000, source: "setting" },
    );
    expect(stdCompressed.status).toBe(200);
    expect(stdCompressed.headers.get("X-Cache")).toBe("STALE");
    expect(stdCompressed.headers.get("Content-Encoding")).toBe("gzip");

    const std304 = serveTurboCacheEntry(
      {
        request: new Request(url, { headers: { "if-none-match": 'W/"e-std"' } }),
        url,
      },
      { body: bigBody, etag: '"e-std"' } as never,
    );
    expect(std304.status).toBe(304);

    const stdOptions = serveTurboCacheEntry(
      {
        request: new Request(new URL("http://localhost/api/graphql"), { method: "OPTIONS" }),
        url: new URL("http://localhost/api/graphql"),
      },
      { body: "{}" } as never,
    );
    expect(stdOptions.status).toBe(200);

    // Exercise HIT_HEADER_TEMPLATES eviction (>32 origins)
    for (let i = 0; i < 34; i++) {
      const u = new URL("http://localhost/api/collections/posts");
      serveTurboCacheEntry(
        { request: new Request(u, { headers: { origin: `https://hit-${i}.example` } }), url: u },
        { body: "{}" } as never,
      );
    }
  });
});

describe("handleRateLimit & RateLimiter deep behavioral coverage", () => {
  const resolve = vi.fn(async () => new Response("OK", { status: 200 }));

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitBuckets();
    ctrl.isStaticFlag = false;
    ctrl.isBootstrapFlag = false;
    ctrl.pressureScale = 1;
    ctrl.rejectMutations = false;
    ctrl.multiTenant = false;
    ctrl.tenantFromHostname = null;
    delete (globalThis as Record<symbol, unknown>)[SESSION_PEEKER_KEY];
    delete process.env.RATE_LIMIT_MAX_REQUESTS;
    delete process.env.RATE_LIMIT_COMMERCE_MAX_REQUESTS;
    delete process.env.RATE_LIMIT_WINDOW_MS;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    delete (globalThis as Record<symbol, unknown>)[SESSION_PEEKER_KEY];
    delete process.env.RATE_LIMIT_MAX_REQUESTS;
    delete process.env.RATE_LIMIT_COMMERCE_MAX_REQUESTS;
    delete process.env.RATE_LIMIT_WINDOW_MS;
  });

  it("resolves adaptive user tiers from session peeker (HTTP plain vs HTTPS __Host- only) and handles peeker errors", () => {
    // No peeker registered
    expect(peekSessionUserSync("s1", "t1")).toBeNull();

    // Register peeker
    (globalThis as Record<symbol, unknown>)[SESSION_PEEKER_KEY] = (sid: string, tid: string) =>
      sid === "admin-sid" && tid === "t1" ? { _id: "a1", role: "admin", isAdmin: true } : null;

    // Missing tenantId must fail closed to null
    expect(peekSessionUserSync("admin-sid", null)).toBeNull();
    expect(peekSessionUserSync("admin-sid", "t1")).toMatchObject({ role: "admin" });

    // HTTP allows plain session cookie -> admin 10x
    const httpEv = createMockEvent("/api/collections/posts", {
      method: "POST",
      protocol: "http:",
      hostname: "app.example.com",
      tenantId: "t1",
      cookies: { [SESSION_COOKIE_NAME]: "admin-sid" },
    });
    expect(resolveAdaptiveUserTier(httpEv)).toEqual({ role: "admin", multiplier: 10 });

    // HTTPS accepts ONLY __Host- cookie, rejecting plain cookie downgrade
    const httpsPlainEv = createMockEvent("/api/collections/posts", {
      method: "POST",
      protocol: "https:",
      hostname: "app.example.com",
      tenantId: "t1",
      cookies: { [SESSION_COOKIE_NAME]: "admin-sid" },
    });
    expect(resolveAdaptiveUserTier(httpsPlainEv)).toEqual({ role: "anonymous", multiplier: 1 });

    const httpsHostEv = createMockEvent("/api/collections/posts", {
      method: "POST",
      protocol: "https:",
      hostname: "app.example.com",
      tenantId: "t1",
      cookies: { [`__Host-${SESSION_COOKIE_NAME}`]: "admin-sid" },
    });
    expect(resolveAdaptiveUserTier(httpsHostEv)).toEqual({ role: "admin", multiplier: 10 });

    // Throwing peeker returns null safely
    (globalThis as Record<symbol, unknown>)[SESSION_PEEKER_KEY] = () => {
      throw new Error("peeker exploded");
    };
    expect(peekSessionUserSync("admin-sid", "t1")).toBeNull();
  });

  it("handles static/bootstrap skip, production ceiling, commerce 40% default, window env, and guest/staff tiers", async () => {
    // Bootstrap routes are no longer exempt: /login POST must consume a bucket
    // so credential stuffing cannot spray the 5-attempt lockout for free.
    ctrl.isBootstrapFlag = true;
    const bootRes = await handleRateLimit({
      event: createMockEvent("/login", { method: "POST", ip: "198.51.100.50" }),
      resolve,
    });
    expect(bootRes.headers.get("x-ratelimit-limit")).not.toBeNull();

    // First-install and the test harness remain exempt.
    const setupRes = await handleRateLimit({
      event: createMockEvent("/api/setup/complete", { method: "POST", ip: "198.51.100.50" }),
      resolve,
    });
    expect(setupRes.headers.get("x-ratelimit-limit")).toBeNull();
    const testingRes = await handleRateLimit({
      event: createMockEvent("/api/testing", { method: "POST", ip: "198.51.100.50" }),
      resolve,
    });
    expect(testingRes.headers.get("x-ratelimit-limit")).toBeNull();
    ctrl.isBootstrapFlag = false;

    // Production default general ceiling = 100, commerce default = 40% = 40
    vi.stubEnv("NODE_ENV", "production");
    process.env.RATE_LIMIT_WINDOW_MS = "10000";

    const prodDefault = await handleRateLimit({
      event: createMockEvent("/api/posts", { method: "POST", ip: "198.51.100.51" }),
      resolve,
    });
    expect(prodDefault.headers.get("x-ratelimit-limit")).toBe("100");
    expect(prodDefault.headers.get("x-ratelimit-tenant-remaining")).toBeNull();

    const prodCommerce = await handleRateLimit({
      event: createMockEvent("/api/commerce/checkout", { method: "POST", ip: "198.51.100.51" }),
      resolve,
    });
    expect(prodCommerce.headers.get("x-ratelimit-limit")).toBe("40");
    expect(prodCommerce.headers.get("x-ratelimit-lane")).toBe("commerce");
    // Checkout is commerce-sensitive (cost 4), so remaining = 36
    expect(prodCommerce.headers.get("x-ratelimit-remaining")).toBe("36");

    // Guest tier (2x) with multi-tenant enabled emits x-ratelimit-tenant-remaining
    ctrl.multiTenant = true;
    ctrl.tenantFromHostname = "tenant-alpha";
    const guestEv = createMockEvent("/api/posts", {
      method: "POST",
      ip: "198.51.100.52",
      user: { _id: "g1", role: "guest" },
    });
    const guestRes = await handleRateLimit({ event: guestEv, resolve });
    expect(guestRes.headers.get("x-ratelimit-limit")).toBe("200");
    expect(guestRes.headers.get("x-ratelimit-tenant-remaining")).toBeTruthy();
  });

  it("exercises RateLimiter IPUA, cookie rule (minting & error tolerance), all time units, default options, and token refill", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));

    // 1. IPUA rule distinguishes by User-Agent + exercises rates nested config & numeric ms unit
    const ipuaLimiter = new RateLimiter({ rates: { IPUA: [1, 5000] } });
    const chromeEv = createMockEvent("/login", {
      method: "POST",
      ip: "203.0.113.10",
      userAgent: "Chrome/1",
    });
    const firefoxEv = createMockEvent("/login", {
      method: "POST",
      ip: "203.0.113.10",
      userAgent: "Firefox/1",
    });
    expect(await ipuaLimiter.check(chromeEv)).toEqual({ limited: false });
    expect(await ipuaLimiter.check(chromeEv)).toEqual({ limited: true, reason: "IPUA" });
    expect(await ipuaLimiter.check(firefoxEv)).toEqual({ limited: false });

    // Token refill after advancing 5000ms allows Chrome again
    vi.advanceTimersByTime(5000);
    expect(await ipuaLimiter.check(chromeEv)).toEqual({ limited: false });

    // 2. Cookie rule mints cookie when missing, respects existing cookie, survives throwing cookies.set
    const cookieLimiter = new RateLimiter({
      cookie: { name: "rl_cid", rate: [1, "h"] },
    });
    const firstCookieEv = createMockEvent("/login", {
      method: "POST",
      protocol: "https:",
      ip: "203.0.113.11",
    });
    expect(await cookieLimiter.check(firstCookieEv)).toEqual({ limited: false });
    expect(firstCookieEv.cookies.set).toHaveBeenCalledWith(
      "rl_cid",
      expect.any(String),
      expect.objectContaining({ path: "/", httpOnly: true, sameSite: "lax", secure: true }),
    );
    // Same event now has minted cookie in cookieStore -> second call hits cookie limit
    expect(await cookieLimiter.check(firstCookieEv)).toEqual({ limited: true, reason: "cookie" });

    // Throwing cookies.set is safely suppressed
    const throwCookieEv = createMockEvent("/login", { method: "POST", ip: "203.0.113.12" });
    vi.mocked(throwCookieEv.cookies.set).mockImplementationOnce(() => {
      throw new Error("headers already sent");
    });
    expect(await cookieLimiter.check(throwCookieEv)).toEqual({ limited: false });

    // 3. All parseRateTuple string units + default fallback constructor
    for (const unit of ["ms", "s", "m", "h", "d", "unknown-unit"] as const) {
      const unitLimiter = new RateLimiter({ IP: [1, unit] });
      const ev = createMockEvent("/action", { method: "POST", ip: `203.0.113.${unit.length}` });
      expect(await unitLimiter.isLimited(ev)).toBe(false);
      expect(await unitLimiter.isLimited(ev)).toBe(true);
    }

    const defaultLimiter = new RateLimiter({ maxRequests: 1, windowMs: 2000 });
    const defEv = createMockEvent("/action", { method: "POST", ip: "203.0.113.99" });
    expect(await defaultLimiter.isLimited(defEv)).toBe(false);
    expect(await defaultLimiter.isLimited(defEv)).toBe(true);
  });
});
