/**
 * @file src/hooks/handle-turbo-pipeline.server.ts
 * @description
 * Consolidated high-performance middleware pipeline for SveltyCMS.
 *
 * ### Pipeline (in order of execution cost)
 * 1. Static Asset Fast Exit      — regex match + zero logic
 * 2. Bootstrap Route Bypass      — /setup, /login (no logic)
 * 3. System State Gate           — block if FAILED or INITIALIZING
 * 4. Setup Completeness Gate     — redirect to /setup if config missing
 * 5. CORS Preflight Fast Exit    — handle OPTIONS requests
 * 6. Post-resolve security headers + immutable static cache headers
 *
 * Optimized to minimize work for hot paths and static content.
 * All post-resolve header writes use `withMutableHeaders` (immutable Response safety).
 */

import { dev } from "$app/env";
import {
  getSetupState,
  SetupState,
  isSetupComplete,
  getFastSetupCacheGeneration,
  getTestSecret,
} from "@utils/server/setup-check";
import { getOverallState, getSystemState, isSystemReady } from "@src/stores/system/state.svelte.ts";
import { timingSafeStringEqual } from "@utils/native-utils";
import { isRedirect, isHttpError, type RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import type { DatabaseAdapter, DatabaseId } from "@src/databases/db-interface";
import type { User } from "@src/databases/auth/types";
import { isAdmin } from "@src/databases/auth/constants";
import { readSessionCookie } from "@utils/security/session-cookie";
import {
  isApiLike,
  isBootstrapRoute,
  isStaticOrInternalRequest,
  isDynamicDocumentRoute,
  classifyRequest,
  INTERNAL_PATH_REGEX,
  STATIC_EXT_REGEX,
  restrictedResponse,
  boundaryResponse,
  withMutableHeaders,
  resolveTestMode,
} from "@src/utils/hook-utils";
import {
  API_CONTENT_SECURITY_POLICY,
  BASE_HEADERS,
  MEDIA_RESOURCE_HEADERS,
} from "../utils/security/constants";
import {
  applyAllSecurityHeaders,
  applyPreviewFrameHeaders,
  applyStaticAssetHeaders,
} from "./handle-security-headers";
import { getTurboAuthContext } from "@src/databases/auth/turbo-auth-cache";
import { resolveRequestTenant } from "./request-tenant";
import { logger } from "@src/utils/logger";
import { getHeapStatistics } from "node:v8";
import { getHardwareProfile, hardwareDiagnostics } from "@utils/hardware-profile";
import { lazyModule } from "@utils/lazy-module";

/** Cached lazy handle to the settings service — one module-registry lookup instead of one per call. */
const getSettingsService = /* @__PURE__ */ lazyModule(
  () => import("@src/services/core/settings-service"),
);

/** Cached lazy handle to the DB module — one module-registry lookup instead of one per call. */
const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

// Hook is initialized lazily
let cachedDbAdapter: DatabaseAdapter | null = null;
let healthHeaders: Record<string, string> | null = null;

// 🚀 DEDUP: a single shared init promise prevents concurrent requests from
// racing `if (!cachedDbAdapter) { await import(...) }` and importing the DB
// module N times during the same tick (cold-start thundering herd).
let dbAdapterInitPromise: Promise<DatabaseAdapter | null> | null = null;
async function ensureCachedDbAdapter(): Promise<DatabaseAdapter | null> {
  // 🐛 FRESHNESS: never reuse a dead adapter — after graceful shutdown, HMR
  // reloads, or failover/reconnection the cached instance holds a defunct
  // connection; health checks would report "healthy" while every query throws.
  if (
    cachedDbAdapter &&
    typeof cachedDbAdapter.isConnected === "function" &&
    cachedDbAdapter.isConnected()
  ) {
    return cachedDbAdapter;
  }
  if (!dbAdapterInitPromise) {
    dbAdapterInitPromise = (async () => {
      const { getDbInitPromise, getDb } = await loadDbModule();
      await getDbInitPromise(false, "CORE");
      cachedDbAdapter = getDb();
      return cachedDbAdapter;
    })().finally(() => {
      dbAdapterInitPromise = null;
    });
  }
  return dbAdapterInitPromise;
}

// --- HELPERS ---

/** Monotonic suffix: two requests in the same millisecond get distinct IDs. */
let requestIdSeq = 0;

/**
 * CSPRNG entropy pool amortized across 1,024 requests per `crypto.getRandomValues` call.
 * Throws fail-closed if Web Crypto CSPRNG is unavailable (AGENTS.md §2.1).
 */
const REQUEST_ID_POOL_SIZE = 1024;
const requestIdEntropyPool = new Uint32Array(REQUEST_ID_POOL_SIZE);
let requestIdEntropyCursor = REQUEST_ID_POOL_SIZE;

/** Generates a unique request ID for tracing — CSPRNG-backed, amortized 1024× */
const generateRequestId = () => {
  if (requestIdEntropyCursor >= REQUEST_ID_POOL_SIZE) {
    globalThis.crypto.getRandomValues(requestIdEntropyPool);
    requestIdEntropyCursor = 0;
  }
  const randHex = requestIdEntropyPool[requestIdEntropyCursor++]!.toString(16).padStart(8, "0");
  return randHex + Date.now().toString(36) + (requestIdSeq++).toString(36);
};

/** Logs request performance — ONLY in development mode to avoid string interpolation overhead in production */
const logRequest = (event: RequestEvent, duration: number, status: number) => {
  if (!dev) return; // No-op in production; avoids string interpolation entirely
  const method = event.request.method;
  const path = event.url.pathname;
  const id = event.locals.requestId;
  logger.debug(`[Turbo] ${method} ${path} (${status}) - ${duration.toFixed(2)}ms [ID:${id}]`);
};

let turboHealthState = "";
let turboHealthStateJson = '"SETUP"';

/**
 * Internal health diagnostics gate shared by this responder and `hooks.server.ts`.
 *
 * `NODE_ENV` is deliberately not an input: an unset NODE_ENV must not fail open.
 * Only an explicit harness flag (`IS_TEST_MODE`, `BENCHMARK`, `BENCHMARK_PROFILE`,
 * `HEALTH_DIAGNOSTICS`) or a timing-safe `TEST_API_SECRET` match unlocks the
 * diagnostic payload (`?verbose` / `?hooks` / `?gc`). The fast health JSON stays
 * public.
 */
export function resolveInternalDiagnosticsAllowed(
  env: Record<string, string | undefined>,
  providedTestSecret: string | null | undefined,
  testMode: boolean,
): boolean {
  if (testMode) return true;
  if (env.BENCHMARK === "true") return true;
  if (env.BENCHMARK_PROFILE !== undefined) return true;
  if (env.HEALTH_DIAGNOSTICS === "true") return true;
  const expected = env.TEST_API_SECRET;
  if (!expected || typeof providedTestSecret !== "string" || providedTestSecret.length === 0) {
    return false;
  }
  return timingSafeStringEqual(providedTestSecret, expected);
}

/**
 * Request tracing is an explicit server opt-in (`SVELTY_TRACE=1`) plus the
 * per-request `x-svelty-trace: true` header. The header alone must never create
 * trace context or emit `x-svelty-trace-spans`.
 */
export function resolveTraceEnabled(
  env: Record<string, string | undefined>,
  traceHeader: string | null | undefined,
): boolean {
  return env.SVELTY_TRACE === "1" && traceHeader === "true";
}

/**
 * Fast setup-path predicate. The substring prefilter keeps the locale regex off
 * the common non-setup path while preserving the original `startsWith` match.
 */
function isSetupPath(pathname: string): boolean {
  return (
    pathname.startsWith("/setup") ||
    (pathname.includes("/setup") && /^\/[a-z]{2,5}(-[a-zA-Z]+)?\/setup/.test(pathname))
  );
}

/**
 * Builds a health-check response (de-duplicated from test bypass and regular paths).
 */
function buildHealthResponse(
  searchParams: URLSearchParams,
  providedTestSecret: string | null,
  databaseConnected = false,
): Response {
  if (!healthHeaders) {
    healthHeaders = {
      "Content-Type": "application/json",
      ...BASE_HEADERS,
      "Content-Security-Policy": API_CONTENT_SECURITY_POLICY,
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    };
  }

  const includeDiagnostics =
    searchParams.has("verbose") || searchParams.has("hooks") || searchParams.has("gc");
  // 🔒 SECURITY: the diagnostic payload and `?gc` are internal-only. Gate on an
  // explicit harness flag or a timing-safe test secret — never on NODE_ENV.
  const diagnosticsEnabled =
    includeDiagnostics &&
    resolveInternalDiagnosticsAllowed(
      process.env,
      providedTestSecret,
      resolveTestMode(process.env),
    );
  // 🔴 READINESS TRUTHFULNESS (2026-09-28): this fast responder used to report
  // `overallStatus: "READY"` from DB presence alone, so harnesses (and operator
  // probes) saw a ready instance while the boot cache-warming subsystem was still
  // `initializing` — benchmark legs then measured the warm-up itself. Report the
  // derived overall state plus the strict `ready` predicate (DB connected AND the
  // boot pre-warm settled) — the same pair the dispatcher's health handler emits.
  const overallState = getOverallState();
  const ready = isSystemReady();

  if (!diagnosticsEnabled) {
    const rawState = String(overallState);
    if (rawState !== turboHealthState) {
      turboHealthState = rawState;
      turboHealthStateJson = JSON.stringify(rawState);
    }
    // Minimal liveness payload: no uptime, DB engine, connection state or
    // version details for anonymous callers.
    const fastBody = `{"status":"${ready ? "healthy" : "initializing"}","overallStatus":${turboHealthStateJson},"ready":${ready}}`;
    return new Response(fastBody, { status: 200, headers: healthHeaders });
  }

  const health: Record<string, unknown> = {
    status: ready ? "healthy" : "initializing",
    overallStatus: overallState,
    ready,
  };

  // Everything below is diagnostics-only: the fast branch above already returned.
  if (searchParams.has("gc")) {
    if (typeof global !== "undefined" && global.gc) {
      global.gc();
    }
    if (typeof Bun !== "undefined" && Bun.gc) {
      Bun.gc(true);
    }
  }
  health.database = databaseConnected ? "connected" : "disconnected";
  health.memory = process.memoryUsage();
  // 🖥️ HARDWARE: what THIS machine derived (pools, caches, workers, compression)
  // plus the actionable heap-alignment verdict — the same payload the API
  // dispatcher's health handler emits, so neither can drift.
  health.hardware = hardwareDiagnostics(getHardwareProfile(), getHeapStatistics().heap_size_limit);

  return new Response(JSON.stringify(health), {
    status: 200,
    headers: healthHeaders,
  });
}

let cachedCorsOriginsRaw: unknown = undefined;
let cachedCorsAllowlistSet: Set<string> = new Set();

function getCorsAllowlistSet(allowedOriginsRaw: unknown): Set<string> {
  if (allowedOriginsRaw === cachedCorsOriginsRaw) {
    return cachedCorsAllowlistSet;
  }
  const allowedOrigins = Array.isArray(allowedOriginsRaw)
    ? allowedOriginsRaw
    : typeof allowedOriginsRaw === "string"
      ? allowedOriginsRaw.split(",").map((s: string) => s.trim())
      : [];

  // Fail-closed allowlist: never emit `*` and never reflect an unmatched Origin
  // (AGENTS.md CORS contract + cors-utils.ts). A configured wildcard is ignored.
  const nextSet = new Set<string>();
  for (let i = 0; i < allowedOrigins.length; i++) {
    const o = allowedOrigins[i];
    if (typeof o === "string" && o.length > 0 && o !== "*") {
      nextSet.add(o);
    }
  }
  cachedCorsOriginsRaw = allowedOriginsRaw;
  cachedCorsAllowlistSet = nextSet;
  return nextSet;
}

/**
 * Inline CORS header generator that reads origins from the database
 * (private settings). This differs from the canonical getCorsHeaders in
 * cors-utils.ts which uses hardcoded/env-var origins.
 * Both are used in the pipeline: this for the preflight fast exit,
 * getCorsHeaders (via applyAllSecurityHeaders) for post-resolve headers.
 */
type PrivateSettingGetter = Awaited<ReturnType<typeof getSettingsService>>["getPrivateSettingSync"];
let cachedCorsSettings: PrivateSettingGetter | null = null;

function buildCorsHeaders(
  getPrivateSettingSync: PrivateSettingGetter,
  origin: string | null,
  isApiRoute: boolean,
): Record<string, string> | null {
  const corsEnabled = getPrivateSettingSync("CORS_ENABLED") as boolean;
  if (!isApiRoute) return null;
  // Origin-less OPTIONS are never browser preflights (same-origin clients,
  // curl, health probes) — answer with empty headers instead of a hard 403
  // that would break legitimate same-origin API calls.
  if (!origin) return {};
  if (!corsEnabled) return null;

  const allowedOriginsRaw = getPrivateSettingSync("CORS_ALLOWED_ORIGINS") as unknown;
  if (!getCorsAllowlistSet(allowedOriginsRaw).has(origin)) return null;

  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": (
      (getPrivateSettingSync("CORS_ALLOWED_METHODS") as string[]) || [
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS",
      ]
    ).join(", "),
    "Access-Control-Allow-Headers": (
      (getPrivateSettingSync("CORS_ALLOWED_HEADERS") as string[]) || [
        "Content-Type",
        "Authorization",
      ]
    ).join(", "),
    "Access-Control-Max-Age": String((getPrivateSettingSync("CORS_MAX_AGE") as number) || 86400),
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, X-Total-Count",
  };

  if (getPrivateSettingSync("CORS_ALLOW_CREDENTIALS") as boolean) {
    headers["Access-Control-Allow-Credentials"] = "true";
  }

  return headers;
}

/**
 * Warm CORS path: once the settings service has loaded, preflight headers are
 * built synchronously so a steady OPTIONS request never yields a microtask.
 * `undefined` means "settings not loaded yet" — the caller loads once.
 */
function getCorsHeadersSync(
  origin: string | null,
  isApiRoute: boolean,
): Record<string, string> | null | undefined {
  return cachedCorsSettings ? buildCorsHeaders(cachedCorsSettings, origin, isApiRoute) : undefined;
}

async function getCorsHeadersInline(
  origin: string | null,
  isApiRoute: boolean,
): Promise<Record<string, string> | null> {
  let getter = cachedCorsSettings;
  if (!getter) {
    const mod = await getSettingsService();
    getter = mod.getPrivateSettingSync;
    cachedCorsSettings = getter;
  }
  return buildCorsHeaders(getter, origin, isApiRoute);
}

// ✨ PERFORMANCE: Cache environment lookups to avoid process.env overhead on every request.
// 🛡️ The test-mode flag comes from `hook-utils` (single source of truth): it is
// production-gated on a non-empty TEST_API_SECRET or ALLOW_TEST_MODE_IN_PROD=true.
const IS_PROD_ENV = typeof process !== "undefined" && process.env?.NODE_ENV === "production";
const IS_STRICT_SETUP_CHECK =
  typeof globalThis !== "undefined" &&
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    ?.STRICT_SETUP_CHECK === "true";

const SETUP_COMPLETE_MEMO_TTL_MS = 2000;
let memoizedSetupComplete: boolean | null = null;
let memoizedSetupCompleteAt = 0;
let memoizedSetupGeneration = -1;

/** Read-only view of the process-wide setup flags (avoids repeated `any` casts). */
const setupGlobals = globalThis as typeof globalThis & {
  __SVELTY_SETUP_COMPLETE__?: boolean;
  __SVELTY_SETUP_FORCED_COMPLETE__?: boolean | null;
};

/**
 * Memoized wrapper around `isSetupComplete()` (2s TTL) so READY instances don't
 * hit the filesystem on every request, while still observing a missing
 * `config/private.ts` on fresh installs and immediately observing completion on
 * `/setup`, `/api/setup`, and `/api/testing`.
 *
 * The memo is keyed to the fast-check cache generation so that
 * `invalidateSetupCache()` (setup completion, reset, seeding) cannot be masked
 * by an unexpired TTL — a stale `false` would bounce the first post-setup
 * request back to `/setup`.
 */
function isSetupCompleteMemoized(pathname: string): boolean {
  if (setupGlobals.__SVELTY_SETUP_COMPLETE__ === true) return true;
  if (setupGlobals.__SVELTY_SETUP_FORCED_COMPLETE__ === true) return true;
  const bypassMemo =
    pathname.startsWith("/setup") ||
    /^\/[a-z]{2,5}(-[a-zA-Z]+)?\/setup/.test(pathname) ||
    pathname.startsWith("/api/setup") ||
    pathname.startsWith("/api/testing");
  const now = Date.now();
  const generation = getFastSetupCacheGeneration();
  if (
    !bypassMemo &&
    memoizedSetupComplete !== null &&
    memoizedSetupGeneration === generation &&
    now - memoizedSetupCompleteAt < SETUP_COMPLETE_MEMO_TTL_MS
  ) {
    return memoizedSetupComplete;
  }
  const result = isSetupComplete();
  memoizedSetupComplete = result;
  memoizedSetupCompleteAt = now;
  memoizedSetupGeneration = generation;
  return result;
}

/** Resets the 2s `isSetupComplete()` memo (used by unit tests). */
export function resetSetupCompleteMemo(): void {
  memoizedSetupComplete = null;
  memoizedSetupCompleteAt = 0;
  memoizedSetupGeneration = -1;
}

// Main Turbo Pipeline Hook
export const handleTurboPipeline: Handle = async ({ event, resolve }) => {
  const pathname = event.url.pathname;

  // ── 0. STATIC ASSET DELEGATION (before id/timing/classification) ─────────
  // Playwright attaches x-test-secret to every request; test bypass must not
  // skip CORP/cache headers or setup gates for uploaded media at /files/.
  if (pathname.length > 1 && isStaticOrInternalRequest(pathname)) {
    const staticStart = dev ? performance.now() : 0;
    const response = await resolve(event);
    // Clone headers — resolve() Responses can be immutable
    const out = withMutableHeaders(response, (headers) => {
      if (pathname.startsWith("/files/")) {
        // The files route owns its cache policy: private/protected media is
        // `private, no-store`. Only default public files get the long immutable
        // cache; never overwrite an explicit handler decision.
        if (!headers.has("Cache-Control")) {
          headers.set("Cache-Control", "public, max-age=31536000, immutable");
        }
        for (const [key, value] of Object.entries(MEDIA_RESOURCE_HEADERS)) {
          headers.set(key, value);
        }
      } else {
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
      }
    });
    if (dev) logRequest(event, performance.now() - staticStart, out.status);
    return out;
  }

  // ── 0a. TERMINAL HEALTH CHECK BYPASS ────────────────────────────────────
  // Health checks must be zero-latency and bypass id/classification/test work.
  if (pathname === "/api/system/health" || pathname === "/health") {
    if (
      !cachedDbAdapter ||
      typeof cachedDbAdapter.isConnected !== "function" ||
      !cachedDbAdapter.isConnected()
    ) {
      try {
        cachedDbAdapter = await ensureCachedDbAdapter();
      } catch {
        /* ignore */
      }
    }
    const databaseConnected = Boolean(
      cachedDbAdapter &&
      typeof cachedDbAdapter.isConnected === "function" &&
      cachedDbAdapter.isConnected(),
    );
    return buildHealthResponse(
      event.url.searchParams,
      event.request.headers.get("x-test-secret"),
      databaseConnected,
    );
  }

  // ── 0b. TERMINAL TEST BYPASS ──────────────────────────────────────────
  // Resolve per request: harnesses and unit tests toggle TEST_MODE without a
  // module reload. The resolver keeps the production gate on TEST_API_SECRET /
  // ALLOW_TEST_MODE_IN_PROD.
  const isTestMode = resolveTestMode(process.env);

  // `Headers.get` is case-insensitive: the second lookup was dead, and off-test the
  // read itself is skipped.
  const testSecret = isTestMode ? event.request.headers.get("x-test-secret") : null;

  if (testSecret) {
    const expected = process.env.TEST_API_SECRET || (!IS_PROD_ENV ? getTestSecret() : null);

    if (expected && timingSafeStringEqual(testSecret, expected)) {
      // 🚀 TERMINAL BYPASS: Verified test secret receives full system access.
      // We explicitly skip ALL other middleware by calling the dispatcher or returning a direct response.
      if (
        !cachedDbAdapter ||
        typeof cachedDbAdapter.isConnected !== "function" ||
        !cachedDbAdapter.isConnected()
      ) {
        try {
          await ensureCachedDbAdapter();
        } catch {
          /* ignore */
        }
      }

      const db = cachedDbAdapter;
      logger.debug(
        `[Turbo] TEST BYPASS for ${pathname} (db: ${!!db}, connected: ${db?.isConnected()})`,
      );

      if (pathname.includes("/setup")) {
        logger.debug(`[Turbo] TEST BYPASS for ${pathname} method=${event.request.method}`);
      }

      const sessionId = readSessionCookie(event.cookies);
      if (sessionId) {
        // 🚀 PERFORMANCE: Reuse the in-memory turbo-auth cache instead of a
        // validateSession DB JOIN on every request. The cache is populated by
        // handleAuthorization (_populateTurboAuth) at the end of the previous
        // request; reading it here avoids a redundant auth_sessions⋈auth_users
        // round-trip per request (the single biggest warm-path cost).
        const turboCtx = getTurboAuthContext(sessionId);
        let user: User | null | undefined = turboCtx?.user;
        if (!user?._id) {
          // Cache miss → DB fallback (identical behavior to pre-optimization).
          // Using globalThis access for the auth service to ensure we don't
          // trigger recursive imports.
          const authService = (
            globalThis as {
              __AUTH_INSTANCE__?: { validateSession(sessionId: string): Promise<unknown> };
            }
          ).__AUTH_INSTANCE__;
          if (authService) {
            try {
              const result = await authService.validateSession(sessionId);
              // 🛡️ HARDENING: Handle both high-level Auth (User|null) and
              // adapter (DatabaseResult<User|null>)
              const resultSuccess = (result as { success?: unknown } | null | undefined)?.success;
              user =
                resultSuccess !== undefined
                  ? ((result as { data?: User | null }).data ?? null)
                  : (result as User | null);
            } catch {
              /* ignore session errors in bypass */
            }
          }
        }

        if (user && user._id) {
          // Single apply point (cache-hit AND DB fallback): set user, allow the
          // x-test-tenant-id/x-tenant-id header to override the default tenant
          // (tenant-isolation tests), and propagate roles + bitset the cache
          // already carries so RBAC-aware endpoints see the same privileges as
          // a normal request.
          event.locals.user = user;
          event.locals.session_id = sessionId as DatabaseId;
          event.locals.tenantId = resolveRequestTenant(
            event.request,
            (turboCtx?.tenantId ?? user.tenantId ?? null) as DatabaseId | null,
          );
          if (turboCtx) {
            event.locals.roles = turboCtx.roles;
          }
          logger.debug(
            `[Turbo] Resolved ${turboCtx ? "user from turbo-auth cache" : "REAL user"}: ${user.email}`,
          );
        }
      }

      if (!event.locals.user) {
        // 🛡️ HARDENING: Only fallback to system user for management endpoints or setup.
        // This prevents false positives in integration tests checking for 401/403.
        // Setup: only inject while install is incomplete — never after private.ts exists
        // (admin-takeover class if /api/setup/* still accepted a synthetic admin).
        const setupIncomplete =
          (pathname === "/api/setup" || pathname.startsWith("/api/setup/")) && !isSetupComplete();
        const isManagement =
          pathname === "/api/testing" ||
          pathname.startsWith("/api/testing/") ||
          setupIncomplete ||
          pathname === "/api/system/health" ||
          pathname === "/health" ||
          pathname === "/api/user/login"; // Allow login bypass to proceed

        if (isManagement) {
          event.locals.user = {
            _id: "system",
            role: "admin",
            isAdmin: true,
            email: "system@sveltycms",
          } as User;

          // 🚀 TENANT SYNC: Extract validated tenantId from header if provided in test mode
          const headerTenant = resolveRequestTenant(event.request, null);
          event.locals.tenantId = headerTenant;

          logger.debug(
            `[Turbo] Fallback to SYSTEM user for ${pathname} (Tenant: ${headerTenant || "null"})`,
          );
        } else {
          logger.debug(`[Turbo] No session found and not a management endpoint. Proceeding...`);
        }
      }

      event.locals.isAdmin = isAdmin(event.locals.user);
      event.locals.dbAdapter = db;
      // 🛡️ HARDENING: Only set testBypass when explicitly requested — never in benchmarks.
      if (event.request.headers.get("x-test-security") !== "true") {
        if (event.locals.user) {
          event.locals.__testBypass = true;
        }
      }

      // If it's a health check, return the health response (shared builder)
      // (handled by the terminal health exit before this bypass).

      const response = await resolve(event);
      const previewFramePolicy =
        (event.locals as { previewFrameAncestor?: string }).previewFrameAncestor ||
        Boolean(
          (event.locals as { allowSameOriginPreviewFrame?: boolean }).allowSameOriginPreviewFrame,
        );
      if (previewFramePolicy) {
        return withMutableHeaders(response, (headers) => {
          applyPreviewFrameHeaders(headers, previewFramePolicy);
        });
      }
      return response;
    }
  }

  // ── 0c. REQUEST ID / TIMING / CLASSIFICATION ─────────────────────────────
  // Everything above returns before this point. Only pipeline traffic pays for
  // the ID, the timer, the setup-route predicate and the one-shot classifier.
  const requestId = event.locals.requestId || generateRequestId();
  const requestStart = performance.now();
  event.locals.requestStart = requestStart;
  event.locals.requestId = String(requestId);

  // One derivation reused by the deep-setup check and the bootstrap bypass below — both
  // previously re-tested the same two predicates on every request. Semantics unchanged.
  const isSetupRoute = isSetupPath(pathname);

  // 🚀 ONE-SHOT CLASSIFICATION: Computes isStatic/isApi/isBootstrap/isPublic once
  // and stores them on locals.__flags for the downstream hooks.
  classifyRequest(pathname, event.locals);

  const isHttps = event.url.protocol === "https:";
  const isApiRoute = isApiLike(pathname);
  const origin = event.request.headers.get("Origin");

  // Base security header map
  const baseHeaderMap = BASE_HEADERS;

  try {
    // ── 2. STATE DISCOVERY (ONE-TIME) ────────────────────────────────────────
    const systemState = getSystemState();
    const overallState = systemState.overallState;
    const isSystemOperationallyReady =
      overallState === "READY" ||
      overallState === "WARMED" ||
      overallState === "WARMING" ||
      overallState === "DEGRADED";

    const isConfigPresent = isSetupCompleteMemoized(pathname);

    let setupState: SetupState;

    if (isSystemOperationallyReady && !isTestMode && isConfigPresent) {
      setupState = SetupState.COMPLETE;
    } else {
      // ── 3. ROBUST SETUP REDIRECT (FAST-PATH) ─────────────────────────────────
      // Shallow check first: If no private.ts, we DEFINITELY need setup.
      const isComplete = isConfigPresent;

      if (!isComplete) {
        if (
          !isSetupRoute &&
          !isApiRoute &&
          !isStaticOrInternalRequest(pathname) &&
          // The setup wizard drives its steps through SvelteKit remote
          // functions — let those through so the wizard can POST its config
          // (they no longer classify as static assets).
          !pathname.startsWith("/_app/remote/")
        ) {
          const returnTo =
            pathname === "/"
              ? ""
              : `?from=${encodeURIComponent(event.url.pathname + event.url.search)}`;
          logger.info(`[Turbo] Config missing, redirecting to /setup from ${pathname}`);
          const response = new Response(null, {
            status: 302,
            headers: {
              ...baseHeaderMap,
              Location: `/setup${returnTo}`,
              "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
              Pragma: "no-cache",
              Expires: "0",
            },
          });
          if (dev) logRequest(event, performance.now() - requestStart, 302);
          return response;
        }
        // Deep check only when config is missing (rare in this path) or to learn whether admin is missing
        setupState = await getSetupState();
      } else if (isTestMode) {
        // Test resets intentionally keep config/private.ts but wipe auth/content state.
        // Re-check the full setup state so black-box tests still see /setup gating.
        setupState = await getSetupState();
      } else {
        // Config is present, but system is not operationally ready yet:
        // check deep setup state so "config present, no admin/roles" (MISSING_ADMIN)
        // is treated as setup-in-progress and redirects to /setup.
        setupState = await getSetupState();
        if (
          setupState === SetupState.MISSING_ADMIN &&
          !isSetupRoute &&
          !isApiRoute &&
          !isStaticOrInternalRequest(pathname) &&
          !pathname.startsWith("/_app/remote/")
        ) {
          const returnTo =
            pathname === "/"
              ? ""
              : `?from=${encodeURIComponent(event.url.pathname + event.url.search)}`;
          logger.info(
            `[Turbo] Setup incomplete (MISSING_ADMIN), redirecting to /setup from ${pathname}`,
          );
          const response = new Response(null, {
            status: 302,
            headers: {
              ...baseHeaderMap,
              Location: `/setup${returnTo}`,
              "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
              Pragma: "no-cache",
              Expires: "0",
            },
          });
          if (dev) logRequest(event, performance.now() - requestStart, 302);
          return response;
        }
      }
    }

    // ── 3b. SETUP ROUTE DEEP STATE CHECK ──────────────────────────────────────
    // CRITICAL: Always perform a deep check for /setup routes, even when the system
    // is operationally READY. Without this, the fast path (isSystemOperationallyReady=true)
    // would set setupState=COMPLETE and block all setup remote function calls
    // (testRedisConnection, testEmailConnection, etc.) with a 302 redirect, returning
    // HTML instead of JSON and causing "Unexpected token '<'" errors.
    {
      const shouldForceDeepSetupCheck = isSetupRoute || IS_STRICT_SETUP_CHECK;
      if (shouldForceDeepSetupCheck) {
        setupState = await getSetupState();
      }
    }
    event.locals.__setupState = setupState;

    // ── 4. DEPRECATED HEALTH CHECK BYPASS (Now at top) ──────────────────────

    // ── 5. BOOTSTRAP ROUTE BYPASS ───────────────────────────────────────────
    const isLoginDuringSetup = pathname === "/login" && setupState !== SetupState.COMPLETE;

    if (isBootstrapRoute(pathname) && !isLoginDuringSetup) {
      // Security Gate: Block /setup routes if setup is already complete
      const shouldEnforceCompletedSetupRedirect = !isTestMode || IS_STRICT_SETUP_CHECK;

      if (
        isSetupRoute &&
        setupState === SetupState.COMPLETE &&
        shouldEnforceCompletedSetupRedirect &&
        (isSystemOperationallyReady || IS_STRICT_SETUP_CHECK)
      ) {
        if (!(
          event.request.method === "POST" &&
          (event.url.pathname + event.url.search).includes("/completeSetup")
        )) {
          logger.debug(`Blocked request to ${pathname} - setup already complete and system ready`);
          return new Response(null, {
            status: 302,
            headers: { Location: "/", ...baseHeaderMap },
          });
        }
      }

      const resolveOptions = isSetupRoute
        ? {
            filterSerializedResponseHeaders: (name: string) => {
              const lower = name.toLowerCase();
              return (
                lower.startsWith("content-") ||
                lower.startsWith("etag") ||
                lower === "set-cookie" ||
                lower === "cache-control"
              );
            },
          }
        : undefined;

      const response = await resolve(event, resolveOptions);
      // `/` is a bootstrap route and also the default Live Preview target: a
      // signed preview frame must keep its same-origin/cross-origin framing
      // allowance here too, otherwise this early exit overwrote the SvelteKit
      // CSP with `frame-ancestors 'none'` and the preview iframe was blocked.
      const previewFramePolicy =
        (event.locals as { previewFrameAncestor?: string }).previewFrameAncestor ||
        Boolean(
          (event.locals as { allowSameOriginPreviewFrame?: boolean }).allowSameOriginPreviewFrame,
        );
      const out = withMutableHeaders(response, (headers) => {
        applyAllSecurityHeaders(
          headers,
          event.url.protocol === "https:",
          event.request.headers.get("origin"),
          pathname,
          previewFramePolicy,
        );
      });
      if (dev) logRequest(event, performance.now() - requestStart, out.status);
      return out;
    }

    // ── 6. SYSTEM STATE GATE ────────────────────────────────────────────────
    if (systemState.overallState === "INITIALIZING" && !pathname.includes("/health")) {
      logger.info(`[Turbo] System initializing, waiting for CORE boot... [ID:${requestId}]`);
      const { getDbInitPromise } = await loadDbModule();
      await getDbInitPromise(false, "CORE");

      // Verify if it failed during wait
      const { getSystemState: getNewState } = await import("@src/stores/system/state.svelte.ts");
      if (getNewState().overallState === "FAILED") {
        return restrictedResponse("FAILED", isApiRoute, baseHeaderMap);
      }
    } else if (systemState.overallState === "FAILED" && !pathname.includes("/health")) {
      const response = withMutableHeaders(
        restrictedResponse("FAILED", isApiRoute, baseHeaderMap),
        (headers) => {
          headers.set("X-Request-ID", requestId.toString());
        },
      );
      if (dev) logRequest(event, performance.now() - requestStart, response.status);
      return response;
    }

    // ── 7. SETUP COMPLETENESS GATE (GRANULAR) ───────────────────────────────
    if (setupState !== SetupState.COMPLETE) {
      const isFinalization =
        event.request.method === "POST" &&
        (event.url.pathname + event.url.search).includes("/completeSetup");
      if (isFinalization) return await resolve(event);

      const destination = "/setup";

      if (isApiRoute) {
        return new Response(
          JSON.stringify({
            error: "Setup incomplete",
            setupState,
            redirectTo: destination,
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json", ...baseHeaderMap },
          },
        );
      }

      if (
        !isStaticOrInternalRequest(pathname) &&
        (!isBootstrapRoute(pathname) || pathname === "/login")
      ) {
        const returnTo =
          pathname === "/" || pathname === "/login"
            ? ""
            : `?from=${encodeURIComponent(event.url.pathname + event.url.search)}`;
        return new Response(null, {
          status: 302,
          headers: {
            ...baseHeaderMap,
            Location: `${destination}${returnTo}`,
            "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
            Pragma: "no-cache",
            Expires: "0",
          },
        });
      }
    }

    // ── 8. CORS PREFLIGHT FAST EXIT (SINGLE CANONICAL HANDLER) ────────────────
    // Every `/api/` OPTIONS request short-circuits here. The API dispatcher and
    // handler layer intentionally carry NO preflight logic of their own — one
    // code path owns allowlist validation, CORS headers, security headers and
    // request-id stamping.
    if (event.request.method === "OPTIONS" && isApiRoute) {
      const corsSync = getCorsHeadersSync(origin, isApiRoute);
      const corsHeaders =
        corsSync === undefined ? await getCorsHeadersInline(origin, isApiRoute) : corsSync;
      if (!corsHeaders) return new Response(null, { status: 403 });

      return withMutableHeaders(
        new Response(null, { status: 204, headers: corsHeaders }),
        (headers) => {
          applyAllSecurityHeaders(headers, isHttps, origin, pathname);
          headers.set("X-Request-ID", requestId.toString());
        },
      );
    }

    // ── 9. FINAL RESOLVE ───────────────────────────────────────────────────
    const response = await resolve(event);

    // ── 10. POST-RESOLVE: Security Headers + Static Asset Caching ──────────
    // Consolidated here to reduce Promise chain depth by 2 hooks.
    // Always clone headers — resolve() Responses are often immutable.
    // `(site)/+layout.server.ts` sets these flags only after HMAC-SHA256
    // `previewService.validateToken(..., url.hostname)` succeeds: same-origin
    // previews set `allowSameOriginPreviewFrame`, cross-origin previews set
    // `previewFrameAncestor` to the signed CMS editor origin.
    const previewFramePolicy =
      (event.locals as { previewFrameAncestor?: string }).previewFrameAncestor ||
      Boolean(
        (event.locals as { allowSameOriginPreviewFrame?: boolean }).allowSameOriginPreviewFrame,
      );

    const out = withMutableHeaders(response, (headers) => {
      const isStaticAsset =
        INTERNAL_PATH_REGEX.test(pathname) ||
        pathname.startsWith("/files/") ||
        (!isDynamicDocumentRoute(pathname) && STATIC_EXT_REGEX.test(pathname));
      if (!isStaticAsset) {
        applyAllSecurityHeaders(headers, isHttps, origin, pathname, previewFramePolicy);
      } else {
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
        // Static assets normally carry no isolation headers; the email logo is
        // the exception (it is embedded from a sandboxed email-preview iframe).
        applyStaticAssetHeaders(headers, pathname);
      }
      headers.set("X-Request-ID", requestId.toString());
    });

    if (dev) logRequest(event, performance.now() - requestStart, out.status);
    return out;
  } catch (err: unknown) {
    if (isRedirect(err) || isHttpError(err)) throw err;
    logger.error(`[Turbo] Pipeline error:`, err);
    const fallback = boundaryResponse(err, isHttps);
    return withMutableHeaders(fallback, (headers) => {
      headers.set("X-Request-ID", requestId.toString());
    });
  }
};
