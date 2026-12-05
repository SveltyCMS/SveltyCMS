/**
 * @file src/hooks/handle-authentication.ts
 * @description
 * Enterprise-grade authentication middleware with session validation, rotation, and multi-tenancy.
 *
 * Runs after handleSystemState confirms the system is ready. Provides:
 * - **Session Management**: Validates session cookies with 3-layer caching (in-memory → Redis → database)
 * - **Security Token Rotation**: Automatic token rotation for active sessions (prevents session hijacking)
 * - **Multi-tenancy**: Hostname-based tenant identification with strict isolation
 * - **Memory Optimization**: LRU cache with TTL-based eviction (no WeakRef GC flakiness)
 * - **Rate Limiting**: Session rotation rate limits to prevent abuse
 * - **Metrics Integration**: Comprehensive tracking via metrics-service
 *
 * ### Features:
 * - Session rotation every 15 minutes for active users
 * - LRU session cache (top 10,000 hot sessions) with TTL eviction
 * - Tenant isolation enforcement (prevents cross-tenant access)
 * - API key auth with usage tracking via `getClientIp()` (no XFF spoofing)
 * - Turbo GET hand-off when `__turboAuth` is already resolved
 * - Login-time turbo-auth write-through via primeSessionMemoryCache
 *
 * @prerequisite handleSystemState has already confirmed readiness
 */

import type { ISODateString } from "@databases/db-interface";
import { generateCsrfToken, ensureCsrfToken, bindCsrfToSession } from "@utils/security/csrf-utils";
import { generateSecureToken, generateUUID } from "@utils/native-utils";
import {
  getSessionCookieName,
  isSecureCookieContext,
  sessionTtlMs,
  isAdmin,
} from "@src/databases/auth/constants";
import {
  readSessionCookie,
  clearAllSessionCookies as clearCookiesHelper,
} from "@utils/security/session-cookie";
import { Policy, hasPolicy } from "./policy";
import type { Role, User } from "@src/databases/auth/types";
import { isValidApiKeyFormat, hashApiKey } from "@src/databases/auth/api-keys";
import { recordApiKeyUsage } from "@src/databases/auth/api-key-usage-accumulator";
import { getCallerRoles, validateSessionMfaRequirement } from "@src/databases/auth/permissions";
import { resolveSessionPermissions } from "@src/databases/auth/session-permissions";
import { isSessionRevoked } from "@src/databases/auth/revocation-epoch";
import { getDistributedRevocationEpoch } from "@src/databases/auth/revocation-publish.server";
import {
  getApiKeyAuthCacheSync,
  getWebsiteTokenAuthCacheSync,
  invalidateApiKeyAuth,
  isApiKeyAuthNegativeHit,
  isWebsiteTokenAuthNegativeHit,
  recordApiKeyAuthMiss,
  recordWebsiteTokenAuthMiss,
  setApiKeyAuthCache,
  setWebsiteTokenAuthCache,
} from "@src/databases/auth/credential-auth-cache";
import { hashCredentialSha256HexSync } from "@src/utils/security/credential-hash";
import type { DatabaseId } from "../content/types";
import { cacheService, SESSION_CACHE_TTL_MS } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import {
  decideSessionRisk,
  evaluateSessionAnomaly,
  isSurfaceStepUp,
  toSafeSessionUser,
  type SessionRiskAction,
} from "@src/databases/auth/session-user";

import { getDbInitPromise, auth, dbAdapter, isDbConnected } from "@src/databases/db";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { metricsService } from "@src/services/observability/metrics-service";
import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { error } from "@sveltejs/kit";
import { AppError, handleApiError, isAppError } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { RateLimiter } from "./handle-rate-limit";
import { resolveRequestTenant } from "./request-tenant";

/** Mask an email for log safety: r***s@web.de */
function maskEmail(email: string): string {
  const atIndex = email.indexOf("@");
  if (atIndex <= 1) return "***@***";
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex);
  return local[0] + "***" + local[local.length - 1] + domain;
}

type ApiKeyAction = "read" | "write" | "delete";

/** Map an HTTP method to the API-key action it requires. */
function apiKeyActionForMethod(method: string): ApiKeyAction {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
    case "OPTIONS":
      return "read";
    case "DELETE":
      return "delete";
    default:
      // POST/PUT/PATCH — and any unknown verb — require write scope (fail closed).
      return "write";
  }
}

/**
 * Enforce an API key's declared scopes against the request method.
 *
 * Empty/absent scopes keep the pre-scope behaviour (the key's permission set
 * alone decides), so existing keys stay backward compatible. Otherwise access
 * is granted when the key carries `admin`, `*`, the bare action, or a scoped
 * action (`<resource>:<action>` / `<resource>:*`).
 */
export function isApiKeyScopeAllowed(
  scopes: unknown,
  method: string,
  pathname?: string,
  /** WebSocket transports have no HTTP namespace; a scoped action is the ceiling. */
  allowUnboundResource = false,
): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) return true;
  const action = apiKeyActionForMethod(method);
  const normalized = scopes
    .filter((scope): scope is string => typeof scope === "string")
    .map((scope) => scope.toLowerCase());
  if (normalized.includes("admin") || normalized.includes("*") || normalized.includes(action)) {
    return true;
  }

  const resource = pathname ? /^\/api\/([^/?#]+)/i.exec(pathname)?.[1]?.toLowerCase() : undefined;
  if (!resource) {
    if (!allowUnboundResource) return false;
    return normalized.some((scope) => {
      const colon = scope.indexOf(":");
      if (colon <= 0) return false;
      const scopeAction = scope.slice(colon + 1);
      return scopeAction === action || scopeAction === "*";
    });
  }
  const singular = resource.endsWith("s") ? resource.slice(0, -1) : resource;
  const resources = new Set([resource, singular]);

  // `<resource>:<action>` / `<resource>:*` is bound to the request's namespace.
  // A scope for one resource must never authorize another (the previous suffix
  // check accepted every `*:read`/`*:write` pair globally).
  for (const scope of normalized) {
    const colon = scope.indexOf(":");
    if (colon <= 0) continue;
    const scopeResource = scope.slice(0, colon);
    const scopeAction = scope.slice(colon + 1);
    if (scopeAction !== action && scopeAction !== "*") continue;
    if (scopeResource === "*" || resources.has(scopeResource)) return true;
  }

  // Legacy resource-only scopes (e.g. `["graphql"]`) predate the
  // `<resource>:<action>` convention. Preserve their original meaning — full
  // access to that resource — without silently granting every other resource.
  return normalized.includes(resource) || normalized.includes(singular);
}

/** RFC 6750-style failure for a revoked/expired API key (never fall through). */
function apiKeyAuthFailure(message: string): Response {
  return new Response(JSON.stringify({ success: false, error: message, code: "API_KEY_INVALID" }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "WWW-Authenticate": 'Bearer error="invalid_token"',
    },
  });
}

/**
 * Resolves the configured cookie path from system settings.
 * Falls back to "/" when COOKIE_PATH is not configured or empty.
 */
function getCookiePath(): string {
  const configuredPath = getPrivateSettingSync("COOKIE_PATH");
  if (configuredPath && typeof configuredPath === "string" && configuredPath.length > 0) {
    logger.debug(`[Auth] Cookie path from settings: ${configuredPath}`);
    return configuredPath;
  }
  logger.debug(`[Auth] Cookie path defaulting to "/"`);
  return "/";
}

import {
  getClientIp,
  getRequestFlags,
  isTestBypassRequest,
  resolveTestMode,
} from "@utils/hook-utils";
import { getPrivateSettingSync, getPublicSettingSync } from "@src/services/core/settings-service";
import { getTenantIdFromHostname } from "@utils/tenant";
import {
  isDemoModeEnabled,
  isMultiTenantEnabled,
  resetMultiTenantCache,
} from "@utils/tenant-isolation.server";
import { assertTenantRequiredForApiPath } from "@utils/security/tenant-required.server";
import { dev } from "$app/env";
import { runWithContext } from "@src/utils/context";
import {
  invalidateTurboAuthContext,
  turboAuthCache,
  getTurboAuthContext,
  rememberTurboSessionSurface,
  setTurboAuthContext,
} from "./handle-turbo-get";
import {
  applyAdapterTenantContext,
  bindRequestDbAdapter,
  runWithTenantAdapter,
} from "@src/databases/tenant-adapter";
import { nowISODateString } from "@utils/date";
import { lazyModule } from "@utils/lazy-module";

const getSessionManagerLazy = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/session-manager"),
);

// --- MODULE-LEVEL CACHES & STATE ---
let rotationRateLimiter: RateLimiter | null = null;

function getCachedSettings() {
  return {
    multiTenant: isMultiTenantEnabled(),
    isDemoMode: isDemoModeEnabled(),
  };
}

/**
 * Lazy initialization for the rotation rate limiter.
 * This runs only once per server lifecycle when the first protected request arrives.
 */
function initRotationRateLimiter() {
  if (rotationRateLimiter) return rotationRateLimiter;

  // JWT_SECRET_KEY is an infrastructure key (config/env only). The sync settings
  // cache may not be warmed yet on API-only cold boots (e.g. benchmark servers
  // that never load a page), so fall back to the runtime env before declaring
  // the secret missing — it arrives via env in every env-based deployment.
  const secret = (getPrivateSettingSync("JWT_SECRET_KEY") as string) || process.env.JWT_SECRET_KEY;
  const isTestMode =
    resolveTestMode(process.env) ||
    process.env.BENCHMARK === "true" ||
    process.env.SVELTY_BENCHMARK_SUITE === "true";
  if (!secret && !dev && !isTestMode) {
    logger.error(
      "CRITICAL: JWT_SECRET_KEY is missing in production. Rate limiting will be unreliable.",
    );
  }

  rotationRateLimiter = new RateLimiter({
    IP: [100, "m"],
    cookie: {
      name: "session_rotation_limit",
      secret: secret || (dev ? "dev-only-secret-rotation" : generateSecureToken(32)),
      rate: [100, "m"],
      preflight: true,
    },
  });
  return rotationRateLimiter;
}

/**
 * 🚀 Pre-warms the authentication lazy promises, settings caches, and rate limiters at system startup.
 */
export function prewarmAuthenticationHotPaths(): void {
  getCachedSettings();
  initRotationRateLimiter();
  void getSessionManagerLazy().catch(() => {});
}

// --- IN-MEMORY SESSION CACHE WITH WEAKREF-BASED CLEANUP ---

interface SessionCacheEntry {
  /** Session id this entry belongs to — mirrors the map key's suffix. */
  sessionId?: string;
  /** Tenant namespace of this entry (the other half of the map key). */
  tenantId?: string | null;
  timestamp: number;
  /**
   * Creation time of the underlying session row. Compared against the user /
   * tenant / global revocation epochs on every LRU hit, so a logout-everywhere
   * or a privilege change cannot be outlived by a warm in-memory snapshot.
   */
  issuedAtMs?: number;
  user: User;
  amr?: string[];
  mfaVerifiedAt?: string;
  permMask?: bigint;
  /** Permission epoch the cached mask was resolved at (see session-permissions). */
  permRev?: number;
  boundIp?: string | null;
  boundUserAgent?: string | null;
}

/**
 * Result of a session resolution attempt.
 * - ok        → valid user (all cache layers + DB)
 * - invalid   → definitively invalid (expired / revoked / user deleted / blocked)
 * - transient → could not be resolved right now (DB blip, in-flight coalesce);
 *               the caller must NOT delete the session cookie on this status
 */
export type SessionResolution =
  | {
      status: "ok";
      user: User;
      amr?: string[];
      mfaVerifiedAt?: string;
      permMask?: bigint;
      permRev?: number;
      risk?: SessionRiskAction;
      boundIp?: string | null;
      boundUserAgent?: string | null;
    }
  | { status: "invalid" }
  | { status: "transient" };

const MAX_SESSION_CACHE = 10_000;
/**
 * Key for every in-memory, per-session structure.
 *
 * The session id is a client-supplied cookie value: two tenants can present the
 * same string. Keying these maps by the bare id let a request in tenant B read
 * the user snapshot cached for tenant A *before* the tenant-mismatch check ran.
 * The distributed cache key already carried the tenant; the local tiers now do
 * too.
 */
function memSessionKey(sessionId: string, tenantId?: string | null): string {
  return `${tenantId ?? "global"}:${sessionId}`;
}

/**
 * Delete one session id from a per-session map.
 *
 * With a tenant, the composite key is exact. Without one (SDK callers that only
 * know the id), every namespace is dropped by suffix scan — the maps are bounded
 * and invalidation is rare, whereas leaving a warm entry behind would keep
 * serving a session the caller just revoked.
 */
function deleteSessionEntries<T>(
  map: Map<string, T>,
  sessionId: string,
  tenantId?: string | null,
): void {
  if (tenantId) {
    map.delete(memSessionKey(sessionId, tenantId));
    return;
  }
  const suffix = `:${sessionId}`;
  for (const key of map.keys()) {
    if (key.endsWith(suffix)) map.delete(key);
  }
}

const sessionCache = new Map<string, SessionCacheEntry>();
const lastRefreshAttempt = new Map<string, number>();
const lastRotationAttempt = new Map<string, number>();

/**
 * Distributed revocation markers: the in-process epoch only covers sessions
 * handled by THIS process. A user logout, a tenant lockout, or a
 * logout-everywhere published on worker A lands in the shared cache
 * (`revocation-publish.server.ts`), so a warm LRU snapshot on worker B cannot
 * outlive the change either.
 *
 * All three scopes are compared against the session's issued-at time. The read
 * memo now lives inside `getDistributedRevocationEpoch()` (one cache read per
 * scope per 5s window) — this module keeps no memo of its own. A scope that
 * needs an id the session does not carry costs no round-trip; a cache failure
 * is fail-open (the in-process epoch and the session rows still apply), but a
 * positive marker is never ignored.
 */
async function isRevokedDistributed(
  userId: string | null | undefined,
  issuedAtMs: number | undefined,
  tenantId?: string | null,
): Promise<boolean> {
  if (!issuedAtMs) return false;
  const [userEpoch, tenantEpoch, globalEpoch] = await Promise.all([
    userId ? getDistributedRevocationEpoch("user", userId, tenantId) : Promise.resolve(0),
    tenantId ? getDistributedRevocationEpoch("tenant", tenantId) : Promise.resolve(0),
    getDistributedRevocationEpoch("global"),
  ]);
  return (
    (userEpoch > 0 && issuedAtMs < userEpoch) ||
    (tenantEpoch > 0 && issuedAtMs < tenantEpoch) ||
    (globalEpoch > 0 && issuedAtMs < globalEpoch)
  );
}

/**
 * The one revocation gate every session read path shares (warm LRU snapshot,
 * session-store entry, distributed `session:<tenant>:<id>` snapshot).
 *
 * Order is deliberate — local, then distributed:
 * 1. `isSessionRevoked()` reads the in-process global/tenant/user epochs with no
 *    I/O (~10-30ns), so a revoke this worker already observed short-circuits
 *    here and never pays a cache round-trip.
 * 2. Only when the local check passes are the distributed markers read
 *    (`isRevokedDistributed`, memoized to one read per scope per 5s). The read
 *    is fail-open (`0`), so an unreadable cache never revokes a session; a
 *    positive marker always wins. Both compare against the session's issue time,
 *    so a session issued after the marker survives.
 *
 * No issue time means nothing to compare → not revoked. The hot path allocates
 * only the promise this `async` call already returns.
 */
async function isSessionRevokedEverywhere(
  issuedAtMs: number | undefined,
  userId?: string | null,
  tenantId?: string | null,
): Promise<boolean> {
  if (!issuedAtMs) return false;
  if (isSessionRevoked(issuedAtMs, userId ?? undefined, tenantId)) return true;
  return isRevokedDistributed(userId, issuedAtMs, tenantId);
}

/** Best-effort creation time for a stored session row (falls back to "now"). */
function issuedAtFromSession(session: unknown, fallback: number): number {
  const raw =
    (session as { createdAt?: unknown } | null)?.createdAt ??
    (session as { issuedAt?: unknown } | null)?.issuedAt;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  if (raw instanceof Date) return raw.getTime();
  return fallback;
}

/**
 * Successor session id for sessions this process rotated a moment ago.
 * A request already in flight with the old cookie must NOT clear it: the
 * rotation response owns the new cookie, and clearing the stale variant
 * afterwards wiped the fresh session — the observed "random sign-out" when a
 * hover-preload and its navigation request race the 15-minute rotation.
 */
const recentRotations = new Map<string, { id: string; at: number }>();
const ROTATION_GRACE_MS = 2 * 60 * 1000;
/** Prevent two concurrent requests from rotating the same session twice. */
const rotationInFlight = new Set<string>();

// Single-flight: coalesce concurrent cold-session validations instead of
// denying the losers (which previously logged users out on cold start).
const inflightSessionChecks = new Map<string, Promise<SessionResolution>>();

/**
 * Session rotation interval — 15 minutes, per industry best practice.
 * Balances security (regular token refresh) with reduced database write impact.
 */
const SESSION_ROTATION_INTERVAL_MS = 15 * 60 * 1000;

// 🛡️ Bounded NEGATIVE session cache — an EXACT Map with TTL, never a Bloom
// filter: a Bloom false positive would randomly reject VALID sessions
// (users logged out by a probabilistic collision on the auth gate). The Map
// has deterministic zero-false-positive semantics with the same bounded memory.
const MAX_NEGATIVE_CACHE = 10_000;
const NEGATIVE_CACHE_TTL_MS = 60_000; // 1 minute negative-hit TTL
const negativeSessionCache = new Map<string, number>();

function isNegativeSessionHit(sessionId: string, tenantId?: string | null): boolean {
  const key = memSessionKey(sessionId, tenantId);
  const expiry = negativeSessionCache.get(key);
  if (!expiry) return false;
  if (Date.now() > expiry) {
    negativeSessionCache.delete(key);
    return false;
  }
  return true;
}

function addNegativeSessionHit(sessionId: string, tenantId?: string | null): void {
  if (negativeSessionCache.size >= MAX_NEGATIVE_CACHE) {
    const oldestKey = negativeSessionCache.keys().next().value;
    if (oldestKey) negativeSessionCache.delete(oldestKey);
  }
  negativeSessionCache.set(memSessionKey(sessionId, tenantId), Date.now() + NEGATIVE_CACHE_TTL_MS);
}

/**
 * Cooldown for log-only session-context anomaly warnings (per session).
 * IP / user-agent drift is reported at most once per hour per session to keep
 * rotating-NAT / mobile-network noise out of the logs.
 */
const SESSION_ANOMALY_LOG_COOLDOWN_MS = 60 * 60 * 1000;
const lastAnomalyLog = new Map<string, number>();

/**
 * Gets a session from the cache (LRU eviction, no WeakRef).
 */
function getSessionFromCache(
  sessionId: string,
  tenantId?: string | null,
): SessionCacheEntry | null {
  const now = Date.now();
  const key = memSessionKey(sessionId, tenantId);
  const entry = sessionCache.get(key);
  if (entry && now - entry.timestamp < SESSION_CACHE_TTL_MS) {
    // Only re-insert to track LRU order when cache is full/near capacity (>80%)
    if (sessionCache.size >= MAX_SESSION_CACHE * 0.8) {
      sessionCache.delete(key);
      sessionCache.set(key, entry);
    }
    return entry;
  }
  // Expired entry — drop it immediately
  if (entry) sessionCache.delete(key);
  return null;
}

// 🚀 Zero-overhead sync session peeker hook for handleRateLimit adaptive user tiers.
// Tenant-aware: the caller supplies `event.locals.tenantId`, so the peek can only
// ever read the entry for that tenant (an id without a tenant reads the `global`
// namespace — never another tenant's snapshot).
const SESSION_PEEKER_KEY = Symbol.for("svelty.session.peeker");
(globalThis as any)[SESSION_PEEKER_KEY] = (sessionId: string, tenantId?: string | null) => {
  const entry = getSessionFromCache(sessionId, tenantId);
  return entry?.user ?? null;
};

/**
 * Sets a session in the cache with LRU eviction.
 */
function setSessionInCache(
  sessionId: string,
  entry: SessionCacheEntry,
  tenantId?: string | null,
): void {
  const key = memSessionKey(sessionId, tenantId);
  entry.sessionId = sessionId;
  entry.tenantId = tenantId ?? null;
  if (sessionCache.has(key)) sessionCache.delete(key);
  sessionCache.set(key, entry);
  if (sessionCache.size > MAX_SESSION_CACHE) {
    const firstKey = sessionCache.keys().next().value;
    if (firstKey) sessionCache.delete(firstKey);
  }
}

// Periodic cleanup — guarded against duplicate timers on HMR reload
const SESSION_CLEANUP_KEY = "__svelty_session_cleanup__";
if (typeof setInterval !== "undefined" && !(globalThis as any)[SESSION_CLEANUP_KEY]) {
  const sessionCleanupTimer = setInterval(
    () => {
      const now = Date.now();
      for (const [sessionId, data] of sessionCache.entries()) {
        if (now - data.timestamp > SESSION_CACHE_TTL_MS) sessionCache.delete(sessionId);
      }
      for (const [sessionId, timestamp] of lastRefreshAttempt.entries()) {
        if (now - timestamp > 300_000) lastRefreshAttempt.delete(sessionId);
      }
      for (const [sessionId, timestamp] of lastRotationAttempt.entries()) {
        if (now - timestamp > SESSION_ROTATION_INTERVAL_MS * 2)
          lastRotationAttempt.delete(sessionId);
      }
      for (const [sessionId, rotation] of recentRotations.entries()) {
        if (now - rotation.at > ROTATION_GRACE_MS * 2) recentRotations.delete(sessionId);
      }
      for (const [sessionId, timestamp] of lastAnomalyLog.entries()) {
        if (now - timestamp > SESSION_ANOMALY_LOG_COOLDOWN_MS * 2) lastAnomalyLog.delete(sessionId);
      }
      for (const [sessionId, expiry] of negativeSessionCache.entries()) {
        if (now > expiry) negativeSessionCache.delete(sessionId);
      }
    },
    10 * 60 * 1000,
  );
  // Never keep the process alive purely for cache housekeeping (clean Ctrl+C exit).
  void (sessionCleanupTimer as { unref?: () => void }).unref?.();
  (globalThis as any)[SESSION_CLEANUP_KEY] = sessionCleanupTimer;
}

// --- UTILITY FUNCTIONS ---

/**
 * Idle timeout window (ms) from SESSION_IDLE_HOURS (0 = disabled).
 * Rides on the session-cache LRU timestamps — no extra queries or writes.
 */
function getIdleWindowMs(): number {
  const hours = Number(getPrivateSettingSync("SESSION_IDLE_HOURS")) || 0;
  return hours > 0 ? hours * 60 * 60 * 1000 : 0;
}

/** IP drift is logged. A new user-agent steps mutations up until the user signs in again. */
function recordSessionAnomaly(
  sessionId: string,
  clientIp: string | null | undefined,
  userAgent: string | null | undefined,
  sessionRecord: {
    ipAddress?: string | null;
    ip?: string | null;
    userAgent?: string | null;
  } | null,
  tenantId?: string | null,
): { action: SessionRiskAction; storedIp: string | null; storedUserAgent: string | null } {
  const record = sessionRecord ?? null;
  const storedIp = record?.ipAddress ?? record?.ip ?? null;
  const storedUserAgent = record?.userAgent ?? null;
  const action = decideSessionRisk(
    evaluateSessionAnomaly({
      currentIp: clientIp,
      currentUserAgent: userAgent,
      storedIp,
      storedUserAgent,
    }),
  );
  if (action === "allow") return { action, storedIp, storedUserAgent };

  const now = Date.now();
  const anomalyKey = memSessionKey(sessionId, tenantId);
  const last = lastAnomalyLog.get(anomalyKey);
  if (!last || now - last >= SESSION_ANOMALY_LOG_COOLDOWN_MS) {
    lastAnomalyLog.set(anomalyKey, now);
    logger.warn(
      `[Auth] Session context change (${action}): session=${sessionId.slice(0, 8)}...` +
        (action === "step-up" ? " user-agent changed" : " ip changed"),
    );
  }
  return { action, storedIp, storedUserAgent };
}

function riskFromSurface(
  clientIp: string | null | undefined,
  userAgent: string | null | undefined,
  boundIp?: string | null,
  boundUserAgent?: string | null,
): SessionRiskAction {
  return decideSessionRisk(
    evaluateSessionAnomaly({
      currentIp: clientIp,
      currentUserAgent: userAgent,
      storedIp: boundIp,
      storedUserAgent: boundUserAgent,
    }),
  );
}

/**
 * After a password step-up, treat the current browser as the session's browser
 * on this process, on the turbo context, and in the distributed cache.
 */
export async function adoptSessionSurface(
  sessionId: string,
  ip: string | null,
  userAgent: string | null,
  tenantId?: string | null,
): Promise<void> {
  const mem = getSessionFromCache(sessionId, tenantId);
  if (mem) {
    mem.boundIp = ip;
    mem.boundUserAgent = userAgent;
  }
  rememberTurboSessionSurface(sessionId, ip, userAgent);
  await cacheService
    .set(
      `session-surface:${sessionId}`,
      { ip, userAgent },
      24 * 3600,
      tenantId ?? "global",
      CacheCategory.SESSION,
    )
    .catch((err: unknown) => {
      logger.warn(
        `[Auth] Failed to adopt session surface: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

/**
 * Authoritative role read for permission refreshes.
 *
 * Deliberately uncached (no `rolesCache`, no shared cache): a refresh only runs
 * when the epoch says a role row changed, and serving the pre-change roles from
 * a TTL cache would stamp the NEW epoch on the OLD mask — a permanently stale
 * grant, which is the failure this refresh exists to prevent.
 */
async function loadRolesForSessionRefresh(tenantId?: DatabaseId | null): Promise<Role[]> {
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
  const roles = await roleSource.getAllRoles(bypassOpts);
  return Array.isArray(roles) ? roles : [];
}

/**
 * Writes a refreshed mask back to the session so the next request (this process,
 * another worker, or a restart) starts from the fresh value instead of
 * recomputing it.
 */
async function persistSessionPermissions(
  sessionId: string,
  permMask: bigint | undefined,
  permRev: number,
  store?: {
    updateSessionPermissions?: (
      id: DatabaseId,
      mask: bigint | undefined,
      rev: number,
    ) => Promise<void>;
  } | null,
): Promise<void> {
  try {
    let target = store ?? null;
    if (!target) {
      const { getDefaultSessionStore } = await getSessionManagerLazy();
      target = getDefaultSessionStore();
    }
    if (typeof target?.updateSessionPermissions === "function") {
      await target.updateSessionPermissions(sessionId as DatabaseId, permMask, permRev);
    }
  } catch (err: unknown) {
    // The current request is already authorized with the fresh mask; failing to
    // persist only costs one recompute on the next read.
    logger.debug(
      `[Auth] Could not persist refreshed session permissions: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Multi-layer user session retrieval (in-memory → distributed → DB) */
async function getUserFromSession(
  sessionId: string,
  tenantId?: DatabaseId | null,
  clientIp?: string | null,
  userAgent?: string | null,
): Promise<SessionResolution> {
  // Resolve per call: unit/harness code toggles TEST_MODE at runtime, and the
  // resolver keeps the production gate on TEST_API_SECRET / ALLOW_TEST_MODE_IN_PROD.
  const isTestMode = resolveTestMode(process.env);
  // --- Performance Tweak: Negative Caching (deterministic Map, not Bloom) ---
  if (!isTestMode && isNegativeSessionHit(sessionId, tenantId)) return { status: "invalid" };

  const now = Date.now();
  const idleMs = getIdleWindowMs();
  const memCached = getSessionFromCache(sessionId, tenantId);
  if (memCached) {
    // Idle timeout: the LRU entry timestamp is the sliding last-activity clock.
    if (idleMs > 0 && now - memCached.timestamp > idleMs) {
      invalidateSessionCache(sessionId, tenantId);
      addNegativeSessionHit(sessionId, tenantId);
      return { status: "invalid" };
    }
    // Slide the clock — the entry object is shared with the Map.
    memCached.timestamp = now;
    // A warm snapshot must respect revocation: a logout-everywhere, tenant
    // lockout, or privilege change after this session was issued invalidates it
    // even when the store/DB layers are not consulted on this request. The
    // shared gate keeps the ordering local → distributed (see its doc): a
    // locally-known revoke never pays a cache read.
    if (await isSessionRevokedEverywhere(memCached.issuedAtMs, memCached.user?._id, tenantId)) {
      invalidateSessionCache(sessionId, tenantId);
      addNegativeSessionHit(sessionId, tenantId);
      return { status: "invalid" };
    }
    // NOTE: cached users are snapshots — a NEW block is detected via cache
    // invalidation on block/unblock/delete (batchAction purge), after which the
    // next request re-validates against the DB and hits the blocked check below.
    //
    // The permission mask is the one field a snapshot must NOT freeze: a role or
    // permission change bumps the permission epoch, and a warm session stamped
    // with an older epoch re-resolves its mask here — that is how a revocation
    // reaches a session issued hours ago instead of waiting for it to expire.
    const freshPerm = await resolveSessionPermissions({
      user: memCached.user,
      permMask: memCached.permMask,
      permRev: memCached.permRev,
      loadRoles: () => loadRolesForSessionRefresh(tenantId),
    });
    if (freshPerm.refreshed) {
      memCached.permMask = freshPerm.permMask;
      memCached.permRev = freshPerm.permRev;
      void persistSessionPermissions(sessionId, freshPerm.permMask, freshPerm.permRev);
    }
    return {
      status: "ok",
      user: memCached.user,
      amr: memCached.amr,
      mfaVerifiedAt: memCached.mfaVerifiedAt,
      permMask: freshPerm.permMask,
      permRev: freshPerm.permRev,
      risk: riskFromSurface(clientIp, userAgent, memCached.boundIp, memCached.boundUserAgent),
      boundIp: memCached.boundIp,
      boundUserAgent: memCached.boundUserAgent,
    };
  }

  // Fallback to checking the default SessionStore (holds active in-memory/Redis sessions)
  try {
    const { getDefaultSessionStore } = await getSessionManagerLazy();
    const store = getDefaultSessionStore();
    // Credential stripping at the store boundary (defense-in-depth: the store
    // already strips on set, but a stale pre-strip entry must never leak).
    if (typeof store.getSessionData === "function") {
      const storedData = await store.getSessionData(sessionId as DatabaseId);
      if (storedData) {
        const safeStoredUser = toSafeSessionUser(storedData.user);
        const storedPermMask =
          storedData.permMask !== undefined ? BigInt(storedData.permMask) : undefined;
        const issuedAtMs = storedData.issuedAtMs ?? now;
        // The store's own read already applies the local + tenant/global markers
        // (session-manager); this adds the distributed USER marker (and re-reads
        // the other scopes, which the 5s memo makes free) so a password reset or
        // logout-everywhere on another worker is honoured here too.
        if (await isSessionRevokedEverywhere(issuedAtMs, safeStoredUser?._id, tenantId)) {
          invalidateSessionCache(sessionId, tenantId);
          addNegativeSessionHit(sessionId, tenantId);
          return { status: "invalid" };
        }
        const freshPerm = await resolveSessionPermissions({
          user: safeStoredUser as User,
          permMask: storedPermMask,
          permRev: storedData.permRev,
          loadRoles: () => loadRolesForSessionRefresh(tenantId),
        });
        if (freshPerm.refreshed) {
          await persistSessionPermissions(sessionId, freshPerm.permMask, freshPerm.permRev, store);
        }
        setSessionInCache(
          sessionId,
          {
            user: safeStoredUser,
            timestamp: now,
            issuedAtMs,
            amr: storedData.amr,
            mfaVerifiedAt: storedData.mfaVerifiedAt,
            permMask: freshPerm.permMask,
            permRev: freshPerm.permRev,
          },
          tenantId,
        );
        return {
          status: "ok",
          user: safeStoredUser,
          amr: storedData.amr,
          mfaVerifiedAt: storedData.mfaVerifiedAt,
          permMask: freshPerm.permMask,
          permRev: freshPerm.permRev,
        };
      }
    } else {
      const storedUser = await store.get(sessionId as DatabaseId);
      if (storedUser) {
        const safeStoredUser = toSafeSessionUser(storedUser);
        // A `get`-only store hands back a bare `User`, which carries no session
        // issue time — a marker cannot be ordered against it, so the gate is a
        // no-op unless the store also attaches `issuedAtMs`. That store's own
        // read already applies the local + tenant/global markers.
        const storeIssuedAt = (storedUser as { issuedAtMs?: unknown }).issuedAtMs;
        const issuedAtMs =
          typeof storeIssuedAt === "number" && Number.isFinite(storeIssuedAt)
            ? storeIssuedAt
            : undefined;
        if (
          issuedAtMs !== undefined &&
          (await isSessionRevokedEverywhere(issuedAtMs, safeStoredUser?._id, tenantId))
        ) {
          invalidateSessionCache(sessionId, tenantId);
          addNegativeSessionHit(sessionId, tenantId);
          return { status: "invalid" };
        }
        setSessionInCache(
          sessionId,
          { user: safeStoredUser, timestamp: now, issuedAtMs },
          tenantId,
        );
        return { status: "ok", user: safeStoredUser };
      }
    }
  } catch (err: any) {
    logger.trace(`SessionStore lookup failed: ${err.message}`);
  }

  try {
    const cacheKey = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
    const redisCached = await cacheService.get<SessionCacheEntry>(cacheKey, tenantId ?? undefined);
    if (redisCached && now - redisCached.timestamp < SESSION_CACHE_TTL_MS) {
      // Idle timeout applies to distributed entries too.
      if (idleMs > 0 && now - redisCached.timestamp > idleMs) {
        invalidateSessionCache(sessionId, tenantId);
        addNegativeSessionHit(sessionId, tenantId);
        return { status: "invalid" };
      }
      // A distributed snapshot is the same trust level as the warm LRU: a
      // logout-everywhere, tenant lockout, or user revoke published after it was
      // written (possibly on another worker) must not be served from here. Same
      // shared gate — local epochs first (no I/O), then the distributed markers.
      const snapshotUser = toSafeSessionUser(redisCached.user);
      const snapshotIssuedAt = redisCached.issuedAtMs ?? now;
      if (await isSessionRevokedEverywhere(snapshotIssuedAt, snapshotUser?._id, tenantId)) {
        invalidateSessionCache(sessionId, tenantId);
        addNegativeSessionHit(sessionId, tenantId);
        return { status: "invalid" };
      }
      setSessionInCache(
        sessionId,
        { user: snapshotUser, timestamp: now, issuedAtMs: snapshotIssuedAt },
        tenantId,
      );
      return { status: "ok", user: snapshotUser };
    }
  } catch (err: any) {
    logger.warn(`Redis session read failed: ${err.message}`);
  }

  // Single-flight: another request is already validating this session — await
  // its outcome instead of denying (denial used to delete the session cookie
  // and log users out on cold start / cache flush).
  const inflight = inflightSessionChecks.get(memSessionKey(sessionId, tenantId));
  if (inflight) return inflight;

  const lastAttempt = lastRefreshAttempt.get(memSessionKey(sessionId, tenantId));
  if (!isTestMode && lastAttempt && now - lastAttempt < 60_000) {
    // A previous validation completed recently but left no cache entry (e.g.
    // transient failure). Do not hammer the DB — stay unauthenticated for this
    // request WITHOUT deleting the cookie; the next request retries.
    return { status: "transient" };
  }

  // dbAdapter is imported at module top; the hook bails earlier when it is
  // missing (pre-CORE boot). Using it directly avoids a dynamic import on the
  // cold path and keeps the single-flight section fully synchronous.
  if (!dbAdapter) {
    logger.warn(`[Auth] No DB adapter available for session validation: ${sessionId}`);
    return { status: "transient" };
  }

  // Use a short-lived pending marker to prevent stampedes while validating
  lastRefreshAttempt.set(memSessionKey(sessionId, tenantId), now);

  const work = (async (): Promise<SessionResolution> => {
    try {
      if (typeof dbAdapter.auth?.validateSession === "function") {
        const valRes = await dbAdapter.auth.validateSession(sessionId as any);
        const user = (valRes as any)?.success !== undefined ? (valRes as any).data : valRes;
        if (user && user._id) {
          if (user.blocked) {
            addNegativeSessionHit(sessionId, tenantId);
            return { status: "invalid" };
          }
          const safeUser = toSafeSessionUser(user);
          const sessionData: SessionCacheEntry = {
            user: safeUser,
            timestamp: now,
            issuedAtMs: now,
          };
          setSessionInCache(sessionId, sessionData, tenantId);
          const cacheKey = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
          await cacheService
            .set(cacheKey, sessionData, Math.ceil(SESSION_CACHE_TTL_MS / 1000), tenantId as any)
            .catch(() => {});
          return { status: "ok", user: safeUser };
        } else if (user === null || (valRes as any)?.success === true) {
          addNegativeSessionHit(sessionId, tenantId);
          return { status: "invalid" };
        }
        // Adapter has validateSession but the lookup failed (transient). Do
        // not fall through to getSessionTokenData + getUserById — that is two
        // extra round-trips on a path that already joined session→user.
        lastRefreshAttempt.delete(memSessionKey(sessionId, tenantId));
        return { status: "transient" };
      }

      const sessionResult = await dbAdapter.auth.getSessionTokenData(sessionId as any);

      if (!sessionResult?.success) {
        logger.debug(
          `[Auth] getSessionTokenData unsuccessful for sessionId=${sessionId.slice(0, 12)}...`,
        );
        return { status: "transient" };
      }

      if (!sessionResult.data) {
        logger.debug(
          `[Auth] getSessionTokenData returned null data for sessionId=${sessionId.slice(0, 12)}...`,
        );
        addNegativeSessionHit(sessionId, tenantId);
        return { status: "invalid" };
      }

      const expiresAt = new Date(sessionResult.data.expiresAt).getTime();
      if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
        addNegativeSessionHit(sessionId, tenantId);
        return { status: "invalid" };
      }

      const userResult = await dbAdapter.auth.getUserById(sessionResult.data.user_id as any, {
        suppressErrorLog: true,
      });

      if (userResult?.success) {
        if (userResult.data) {
          const user = userResult.data;
          // 🛡️ Blocked users are cut off at DB re-validation time (not just
          // cached entries) — a block must take effect immediately.
          if (user.blocked) {
            addNegativeSessionHit(sessionId, tenantId);
            return { status: "invalid" };
          }
          const rawSession = sessionResult.data as {
            ipAddress?: string | null;
            ip?: string | null;
            userAgent?: string | null;
            amr?: string[];
            has2fa?: boolean;
            mfaVerifiedAt?: string;
          };
          let storedIp = rawSession.ipAddress ?? rawSession.ip ?? null;
          let storedUserAgent = rawSession.userAgent ?? null;
          try {
            const adopted = await cacheService.get<{
              ip?: string | null;
              userAgent?: string | null;
            }>(`session-surface:${sessionId}`, tenantId ?? "global", CacheCategory.SESSION);
            if (adopted?.ip) storedIp = adopted.ip;
            if (adopted?.userAgent) storedUserAgent = adopted.userAgent;
          } catch (err) {
            logger.debug("[Auth] Session surface cache unavailable", err);
          }
          // IP change is logged. A new user-agent steps mutations up.
          const risk = recordSessionAnomaly(
            sessionId,
            clientIp,
            userAgent,
            { ipAddress: storedIp, userAgent: storedUserAgent },
            tenantId,
          );
          logger.debug(
            `[Auth] Session validated: ${sessionId.slice(0, 8)}... → user ${maskEmail((user as any).email)}`,
          );
          const safeUser = toSafeSessionUser(user);
          const amr: string[] = rawSession.amr ?? (rawSession.has2fa ? ["pwd", "mfa"] : ["pwd"]);
          const mfaVerifiedAt: string | undefined =
            rawSession.mfaVerifiedAt ?? (amr.includes("mfa") ? nowISODateString() : undefined);
          const sessionData: SessionCacheEntry = {
            user: safeUser,
            timestamp: now,
            issuedAtMs: issuedAtFromSession(rawSession, now),
            amr,
            mfaVerifiedAt,
            boundIp: risk.storedIp,
            boundUserAgent: risk.storedUserAgent,
          };
          setSessionInCache(sessionId, sessionData, tenantId);
          const cacheKey = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
          await cacheService
            .set(cacheKey, sessionData, Math.ceil(SESSION_CACHE_TTL_MS / 1000), tenantId as any)
            .catch((err: any) => logger.warn(`Session cache set failed: ${err.message}`));
          return {
            status: "ok",
            user: safeUser,
            amr,
            mfaVerifiedAt,
            risk: risk.action,
            boundIp: risk.storedIp,
            boundUserAgent: risk.storedUserAgent,
          };
        } else {
          // Definitive: User not found in DB
          logger.debug(`[Auth] User not found in DB: ${sessionResult.data.user_id}`);
          addNegativeSessionHit(sessionId, tenantId);
          return { status: "invalid" };
        }
      } else {
        // Transient user lookup error or DB locked. Clear the cooldown to allow immediate retry on next request.
        lastRefreshAttempt.delete(memSessionKey(sessionId, tenantId));
        logger.warn(
          `[Auth] Session validation error for ${sessionId.slice(0, 8)}...: ${userResult?.message || "Unknown"}`,
        );
        return { status: "transient" };
      }
    } catch (err: any) {
      lastRefreshAttempt.delete(memSessionKey(sessionId, tenantId));
      logger.error(`Session validation crashed: ${err.message}`);
      return { status: "transient" };
    }
  })();

  inflightSessionChecks.set(memSessionKey(sessionId, tenantId), work);
  try {
    return await work;
  } finally {
    inflightSessionChecks.delete(memSessionKey(sessionId, tenantId));
  }
}

/**
 * Shared session resolution for WebSocket upgrades.
 *
 * WebSocket handshakes have no `RequestEvent`, so they cannot reuse the
 * `handleAuthentication` hook directly. This thin wrapper runs the SAME
 * pipeline as HTTP sessions (mem LRU → session store → Redis → DB with
 * negative cache, idle window, blocked-user cutoff and single-flight
 * coalescing) so WS upgrades no longer need their own parallel 30s LRU.
 */
export async function resolveSessionForWebSocket(
  sessionId: string,
  opts: { tenantId?: DatabaseId | null; clientIp?: string | null; userAgent?: string | null } = {},
): Promise<{ ok: true; user: User; tenantId: string | null } | { ok: false }> {
  const res = await getUserFromSession(
    sessionId,
    opts.tenantId ?? null,
    opts.clientIp ?? null,
    opts.userAgent ?? null,
  );
  if (res.status !== "ok" || !res.user) return { ok: false };
  const userTenant = (res.user as { tenantId?: string | null }).tenantId;
  return {
    ok: true,
    user: res.user,
    tenantId: userTenant ?? opts.tenantId ?? null,
  };
}

/**
 * Resolve an `Authorization: Bearer <token>` credential during a WebSocket upgrade.
 * Supports `sck_...` API keys and website tokens using the shared auth caches and
 * tenant-isolation checks. Non-browser upgrades without an Origin must authenticate
 * through this path instead of cookies.
 */
export async function resolveBearerTokenForWebSocket(
  tokenValue: string,
  opts: { tenantId?: DatabaseId | null; clientIp?: string | null } = {},
): Promise<{ ok: true; user: User; tenantId: string | null } | { ok: false }> {
  const token = tokenValue.trim();
  if (!token) return { ok: false };
  const scopedTenant = opts.tenantId ?? null;

  if (isValidApiKeyFormat(token)) {
    let hash: string;
    try {
      hash = hashApiKey(token);
    } catch (err) {
      logger.debug("[WS Auth] Failed to hash API key", err);
      return { ok: false };
    }

    if (isApiKeyAuthNegativeHit(hash, scopedTenant)) {
      return { ok: false };
    }

    const cached = getApiKeyAuthCacheSync(hash, scopedTenant);
    if (cached) {
      if (cached.revoked) return { ok: false };
      if (cached.expiresAt && new Date(cached.expiresAt).getTime() <= Date.now()) {
        return { ok: false };
      }
      if (scopedTenant && cached.tenantId && cached.tenantId !== scopedTenant) {
        return { ok: false };
      }
      const cachedUser = cached.user as unknown as User & { scopes?: unknown };
      if (!isApiKeyScopeAllowed(cachedUser.scopes, "GET", "/ws", true)) {
        return { ok: false };
      }
      return {
        ok: true,
        user: cachedUser,
        tenantId: cached.tenantId || scopedTenant || null,
      };
    }

    if (!isDbConnected() || !dbAdapter?.auth?.getApiKey) {
      return { ok: false };
    }

    const res = await dbAdapter.auth.getApiKey(
      hash,
      scopedTenant ? { tenantId: scopedTenant } : withSystemScope("auth-bootstrap"),
    );
    if (!res.success || !res.data) {
      recordApiKeyAuthMiss(hash, scopedTenant);
      return { ok: false };
    }

    const apiKey = res.data;
    if (apiKey.revoked) return { ok: false };
    if (apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() <= Date.now()) {
      return { ok: false };
    }
    if (scopedTenant && apiKey.tenantId && apiKey.tenantId !== scopedTenant) {
      return { ok: false };
    }
    if (!isApiKeyScopeAllowed(apiKey.scopes, "GET", "/ws", true)) {
      return { ok: false };
    }

    const resolvedTenant = (apiKey.tenantId ?? scopedTenant ?? null) as string | null;
    const user = toSafeSessionUser({
      _id: `apikey:${apiKey._id}` as DatabaseId,
      email: `apikey:${apiKey.prefix}@system.internal`,
      role: "guest",
      isAdmin: false,
      permissions: Array.isArray(apiKey.permissions) ? apiKey.permissions : [],
      scopes: apiKey.scopes,
      userId: apiKey.userId,
      tenantId: resolvedTenant ?? undefined,
      lastAuthMethod: "api-key",
    } as User & { scopes?: unknown; userId?: DatabaseId });

    setApiKeyAuthCache(
      hash,
      {
        user: user as unknown as Record<string, unknown>,
        tenantId: resolvedTenant ?? "",
        expiresAt: apiKey.expiresAt ?? null,
        revoked: apiKey.revoked,
      },
      String(apiKey._id),
      scopedTenant,
    ).catch((err) => logger.debug("[WS Auth] Failed to cache API key", err));

    recordApiKeyUsage(
      String(apiKey._id),
      opts.clientIp || "127.0.0.1",
      (apiKey.tenantId ?? scopedTenant) as DatabaseId,
    );

    return { ok: true, user, tenantId: resolvedTenant };
  }

  const tokenHash = hashCredentialSha256HexSync(token);
  if (isWebsiteTokenAuthNegativeHit(tokenHash, scopedTenant)) {
    return { ok: false };
  }

  const cachedToken = getWebsiteTokenAuthCacheSync(tokenHash, scopedTenant);
  if (cachedToken) {
    if (cachedToken.revoked) return { ok: false };
    if (cachedToken.expiresAt && new Date(cachedToken.expiresAt).getTime() <= Date.now()) {
      return { ok: false };
    }
    if (scopedTenant && cachedToken.tenantId && cachedToken.tenantId !== scopedTenant) {
      return { ok: false };
    }
    return {
      ok: true,
      user: cachedToken.user as unknown as User,
      tenantId: cachedToken.tenantId || scopedTenant || null,
    };
  }

  if (!isDbConnected() || !dbAdapter?.system?.websiteTokens?.getByTokenHash) {
    return { ok: false };
  }

  const res = await dbAdapter.system.websiteTokens.getByTokenHash(
    tokenHash,
    scopedTenant ? { tenantId: scopedTenant } : withSystemScope("auth-bootstrap"),
  );
  if (!res.success || !res.data) {
    recordWebsiteTokenAuthMiss(tokenHash, scopedTenant);
    return { ok: false };
  }

  const wt = res.data;
  if (wt.expiresAt && new Date(wt.expiresAt).getTime() <= Date.now()) {
    return { ok: false };
  }
  if (scopedTenant && wt.tenantId && wt.tenantId !== scopedTenant) {
    return { ok: false };
  }

  const resolvedTenant = (wt.tenantId ?? scopedTenant ?? null) as string | null;
  const tokenType = wt.type === "admin-api" ? "admin-api" : "content-api";
  const user = toSafeSessionUser({
    _id: `token:${wt._id}` as DatabaseId,
    email: `token:${wt.name}@system.internal`,
    role: tokenType === "admin-api" ? "admin" : "guest",
    isAdmin: tokenType === "admin-api",
    permissions: Array.isArray(wt.permissions) ? wt.permissions : [],
    tenantId: resolvedTenant ?? undefined,
    lastAuthMethod: "website-token",
  } as User);

  setWebsiteTokenAuthCache(
    tokenHash,
    {
      user: user as unknown as Record<string, unknown>,
      tenantId: resolvedTenant ?? "",
      expiresAt: wt.expiresAt ?? null,
    },
    String(wt._id),
    scopedTenant,
  ).catch((err) => logger.debug("[WS Auth] Failed to cache website token", err));

  return { ok: true, user, tenantId: resolvedTenant };
}

/**
 * Handles automatic session rotation for security.
 */
async function handleSessionRotation(
  event: RequestEvent,
  user: User,
  oldSessionId: string,
): Promise<void> {
  const now = Date.now();
  if (resolveTestMode(process.env)) return; // Disable rotation in test mode to prevent cookie invalidation
  const rotationTenant = event.locals.tenantId as DatabaseId | null | undefined;
  const lastRotation = lastRotationAttempt.get(memSessionKey(oldSessionId, rotationTenant));
  if (lastRotation && now - lastRotation < SESSION_ROTATION_INTERVAL_MS) return;
  // Two parallel requests (hover-preload + navigation) used to rotate the same
  // cookie twice: the second rotation's device-policy eviction deleted the
  // first new session, and whichever Set-Cookie landed last could reference an
  // already-evicted row → instant sign-out. Single-flight per old id.
  if (rotationInFlight.has(oldSessionId)) return;

  const limiter = initRotationRateLimiter();
  try {
    if (await limiter.isLimited(event)) return;
  } catch (err: any) {
    if (dev) {
      logger.debug(`[Auth] Skipping session rotation rate limit check: ${err.message}`);
    } else {
      throw err;
    }
  }

  if (!(auth?.createSession && auth?.destroySession)) return;

  rotationInFlight.add(oldSessionId);
  try {
    // Rotated sessions keep the configured session lifetime (SESSION_TTL_HOURS,
    // default 24h) — rotation must NOT extend the session beyond the policy,
    // and device info is carried over for the device-policy + sessions UI.
    const newSession = await auth.createSession({
      user_id: user._id as DatabaseId,
      expires: new Date(
        Date.now() + sessionTtlMs(getPrivateSettingSync("SESSION_TTL_HOURS")),
      ).toISOString() as ISODateString,
      tenantId: event.locals.tenantId as DatabaseId,
      userAgent: event.request.headers.get("user-agent") || undefined,
      deviceId: event.request.headers.get("x-device-id") || undefined,
      ipAddress: getClientIp(event),
      // Rotation is not a login: the device/parallel caps must not evict the
      // session this request is rotating away from (see the retire below).
      isRotation: true,
    });

    if (newSession && newSession._id !== oldSessionId) {
      const newSessionId = newSession._id;
      const isSecure = isSecureCookieContext(event.url.protocol, event.url.hostname);
      const cookieName = getSessionCookieName(isSecure);

      event.cookies.set(cookieName, newSessionId, {
        // `__Host-` requires path=/, and browsers reject it otherwise — the
        // configurable COOKIE_PATH may only shape the unprefixed dev cookie.
        path: isSecure ? "/" : getCookiePath(),
        httpOnly: true,
        secure: isSecure,
        sameSite: isSecure ? "strict" : "lax",
        maxAge: 60 * 60 * 24 * 30,
      });
      // Re-sign the EXISTING CSRF token for the new session. Rotating the raw
      // token here invalidated the value a parallel tab still held (header vs
      // cookie mismatch → 403). The token is not a session credential; the
      // HttpOnly binding is what moves with the session.
      bindCsrfToSession(event.cookies, isSecure, newSessionId, { rebind: true });

      // Retire the predecessor instead of deleting it. Requests already in
      // flight (data preloads, navigations, another tab) still carry the old
      // id; deleting the row turned those into "invalid session" →
      // clearAllSessionCookies → sign-out. The retired row keeps validating for
      // the grace window and then expires on its own.
      const retiredExpiry = new Date(now + ROTATION_GRACE_MS).toISOString() as ISODateString;
      const retired = await dbAdapter?.auth
        ?.updateSessionExpiry?.(oldSessionId as DatabaseId, retiredExpiry)
        .catch(() => null);
      if (!retired || (retired as { success?: boolean }).success === false) {
        // Adapter without expiry updates (or a failed write) — fall back to the
        // hard delete so the old token never outlives its grace window.
        await auth.destroySession(oldSessionId as DatabaseId).catch(() => {});
      }
      invalidateSessionCache(oldSessionId, event.locals.tenantId as DatabaseId);
      // Do not prime the new session's LRU with the pre-rotation user snapshot:
      // if the user's role changed since login, that snapshot would resurrect
      // the old role for the session lifetime. The next request hydrates the
      // LRU from the freshly created session instead.
      lastRotationAttempt.set(memSessionKey(oldSessionId, rotationTenant), now);
      lastRotationAttempt.set(memSessionKey(newSessionId, rotationTenant), now);
      recentRotations.set(oldSessionId, { id: newSessionId, at: now });
      event.locals.session_id = newSessionId;
    }
  } catch (err: any) {
    logger.error(`Session rotation failed: ${err.message}`);
  } finally {
    rotationInFlight.delete(oldSessionId);
  }
}

/**
 * Determines the secure cookie name for demo tenant identification.
 * Uses __Host- prefix on HTTPS per RFC 6265bis for subdomain isolation.
 */
function getDemoTenantCookieName(isSecure: boolean): string {
  return isSecure ? "__Host-demo_tenant_id" : "demo_tenant_id";
}

/**
 * Reads DEMO_TTL from public settings (default: 60 minutes).
 * Returns the TTL in seconds for cookie maxAge.
 */
function getDemoTTLSeconds(): number {
  try {
    const demoTTL = Number(getPublicSettingSync("DEMO_TTL")) || 60;
    return demoTTL * 60; // Convert minutes to seconds
  } catch {
    return 3600; // Default: 60 minutes
  }
}

function readDemoTenantCookie(cookies: RequestEvent["cookies"], isSecure: boolean): string | null {
  const cookieName = getDemoTenantCookieName(isSecure);
  return (
    cookies.get(cookieName) ||
    // Also check the unprefixed variant for backward compat
    (!isSecure ? null : cookies.get("demo_tenant_id")) ||
    null
  );
}

/**
 * Handles automatic demo tenant generation and seeding.
 * Each visitor gets their own unique tenantId — no hostname-based dedup.
 */
async function handleDemoTenantAssignment(event: RequestEvent, isUserPresent: boolean) {
  const { cookies, url, locals } = event;
  const isSecure = url.protocol === "https:";
  const cookieName = getDemoTenantCookieName(isSecure);
  const tenantIdFromCookie = readDemoTenantCookie(cookies, isSecure);

  if (tenantIdFromCookie) {
    locals.tenantId = tenantIdFromCookie as DatabaseId;
    return;
  }

  // If user has a session cookie but no user is present, skip assignment
  if (readSessionCookie(cookies, isSecure) && !isUserPresent) return;

  // Generate a unique tenantId per visitor — no shared dedup
  const tenantId = generateUUID();

  // SET COOKIE FIRST (before async seeding) to prevent race conditions
  // where sign-up arrives mid-seed and generates a different tenantId.
  const maxAge = getDemoTTLSeconds();
  cookies.set(cookieName, tenantId, {
    path: "/",
    httpOnly: true,
    secure: isSecure,
    sameSite: "lax",
    maxAge,
  });
  locals.tenantId = tenantId as DatabaseId;

  // Seed immediately so the first authenticated demo route has its content tree.
  try {
    const { seedDemoTenant } = await import("@src/services/setup/seed");
    await seedDemoTenant(dbAdapter!, tenantId);
  } catch (e) {
    logger.error(`Failed to seed demo tenant ${tenantId}:`, e);
  }
}

// --- MAIN HOOK ---

export const handleAuthentication: Handle = async ({ event, resolve }) => {
  const { locals, url, cookies } = event;

  // 🚀 TURBO GET FAST-PATH: Auth context already resolved by handleTurboGet.
  // User, roles, and tenantId are pre-injected — skip session validation entirely.
  if (locals.__turboAuth === true) {
    // Keep locals.dbAdapter populated — downstream handlers (GraphQL route,
    // dispatcher) must not see an undefined adapter and fall back to getDb()
    // (identity flips between proxy and raw break schema caches).
    locals.dbAdapter = dbAdapter;
    locals.dbAdapterUnscoped = dbAdapter;
    const tenantP = applyAdapterTenantContext(dbAdapter, locals.tenantId ?? null);
    if (tenantP) await tenantP;
    // 🔒 Tenant fail-closed: this path is pre-authenticated, so a tenant-owned API
    // namespace must not be served when the injected context carries no tenant
    // (MULTI_TENANT on, tenantless request → the handler would read the global layer).
    assertTenantRequiredForApiPath(event.request.method, url.pathname, locals.tenantId ?? null);
    return resolve(event);
  }

  // 🚀 PERFORMANCE: Ultra-fast exit for static assets using pre-computed flags
  const flags = getRequestFlags(locals);
  if (flags.isStatic) return resolve(event);

  // ── Compute cookie config once (used by turbo check + normal flow) ─────
  const isSecure = isSecureCookieContext(url.protocol, url.hostname);
  const cookieName = getSessionCookieName(isSecure);

  // 🧪 TEST-MODE TENANT HEADER: turbo contexts are session-keyed, so every turbo
  // fast path below must re-apply the per-request tenant through
  // resolveRequestTenant — otherwise a tenantId cached for an earlier request on
  // the same session (e.g. tenant A) leaks into later requests for tenant B.
  //
  // 🚀 UNIVERSAL TURBO AUTH: Check session → turbo auth cache BEFORE any
  // dynamic imports, tenant resolution, or CSRF work. On a warm cache hit,
  // this skips ~2ms of per-request auth overhead for ALL request types.
  const bindWarmTurboTenant = async (
    turboCtx: NonNullable<ReturnType<typeof getTurboAuthContext>>,
  ): Promise<void> => {
    const { multiTenant, isDemoMode } = getCachedSettings();
    const testMode = resolveTestMode(process.env);
    let baseTenant: DatabaseId | null = null;
    if (multiTenant || isDemoMode || testMode) {
      baseTenant =
        (turboCtx.tenantId as DatabaseId | null | undefined) ??
        (locals.tenantId as DatabaseId | null | undefined) ??
        (turboCtx.user.tenantId as DatabaseId | null | undefined) ??
        null;
      if (!baseTenant) {
        if (isDemoMode) {
          const cookieTenant = readDemoTenantCookie(cookies, isSecure);
          if (cookieTenant) {
            baseTenant = cookieTenant as DatabaseId;
          } else {
            await handleDemoTenantAssignment(event, true);
            baseTenant = (locals.tenantId as DatabaseId | null | undefined) ?? null;
          }
        } else if (multiTenant) {
          baseTenant = getTenantIdFromHostname(url.hostname, true) as DatabaseId | null;
        }
      }
    }
    const resolved = resolveRequestTenant(event.request, baseTenant);
    locals.tenantId = resolved;
    // Cache only the session's own resolved baseTenant — NEVER a per-request
    // header override (such as `X-Tenant-ID: default` or `x-test-tenant-id`),
    // which would poison every subsequent request on this session.
    if (baseTenant && !turboCtx.tenantId) {
      turboCtx.tenantId = baseTenant;
    }
  };

  const applyWarmTurboSession = async (
    turboCtx: NonNullable<ReturnType<typeof getTurboAuthContext>>,
    sessionId: string,
  ): Promise<Response> => {
    const turboLocals = locals as unknown as Record<string, unknown>;
    turboLocals.user = turboCtx.user;
    turboLocals.roles = turboCtx.roles;
    turboLocals.callerRoles = turboCtx.callerRoles ?? getCallerRoles(turboCtx.user, turboCtx.roles);
    turboLocals.permMask = turboCtx.permMask;
    turboLocals.permRev = turboCtx.permRev;
    turboLocals.isAdmin = turboCtx.isAdmin;
    turboLocals.session_id = sessionId as DatabaseId;
    // Warm sessions bypass the normal auth block below; bind here so a token
    // issued anonymously before login is upgraded on its first authenticated hit.
    bindCsrfToSession(cookies, isSecure, sessionId);
    await bindWarmTurboTenant(turboCtx);
    // 🔒 Tenant fail-closed: this fast path skips session validation, so a
    // tenant-required API path is rejected here when the cached context carries
    // no tenant (MULTI_TENANT on, tenantless request).
    assertTenantRequiredForApiPath(
      event.request.method,
      url.pathname,
      (locals.tenantId as string | null | undefined) ?? null,
    );
    const { multiTenant, isDemoMode } = getCachedSettings();
    const testMode = resolveTestMode(process.env);
    const bound = bindRequestDbAdapter(
      dbAdapter,
      (locals.tenantId as DatabaseId | null | undefined) ?? null,
      multiTenant || isDemoMode || testMode,
    );
    turboLocals.dbAdapter = bound.dbAdapter;
    turboLocals.dbAdapterUnscoped = bound.dbAdapterUnscoped;
    const tenantP = applyAdapterTenantContext(
      bound.dbAdapterUnscoped,
      (locals.tenantId as DatabaseId | null | undefined) ?? null,
    );
    if (tenantP) await tenantP;
    turboLocals.__turboAuth = true;
    return await resolve(event);
  };

  const stripCookies = hasPolicy((locals as { policy?: number }).policy ?? 0, Policy.STRIP_COOKIES);
  const turboSessionId = stripCookies ? null : readSessionCookie(cookies, isSecure);
  // 🛡️ Turbo-auth only for safe methods — mutations must go through CSRF
  const method = event.request.method;
  if (turboSessionId && (method === "GET" || method === "HEAD" || method === "OPTIONS")) {
    // Use the checked accessor: it re-verifies max lifetime, security stamp,
    // local revocation and the distributed revocation marker. The raw cache read
    // let a logged-out/revoked session keep authorizing for the TTL.
    const turboCtx = getTurboAuthContext(turboSessionId);
    // 🛡️ Absolute expiry — never slides on access. Prevents timing attacks
    // that infer session liveness from TTL reset patterns. Reuse the MFA verdict
    // computed when the context was primed; only fall back to a role scan for
    // contexts minted before `mfaSatisfied` existed.
    if (
      turboCtx &&
      Date.now() < turboCtx.expiresAt &&
      turboCtx.mfaPolicyKnown === true &&
      (turboCtx.mfaSatisfied ??
        validateSessionMfaRequirement(turboCtx.user, turboCtx.roles, turboCtx.amr)) &&
      !isSurfaceStepUp(event.request.headers.get("user-agent"), turboCtx.boundUserAgent)
    ) {
      return await applyWarmTurboSession(turboCtx, turboSessionId);
    }
  }

  // Initialize tenant context ONLY if not already set
  if (!locals.tenantId) locals.tenantId = null as any;

  // --- Phase 1: Gated Initialization ---
  // 🚀 Zero-import: setup state is always pre-set by handleTurboPipeline.
  // Use string literals to avoid the dynamic import overhead on every request.
  const setupState = locals.__setupState || "COMPLETE";

  if (setupState !== "COMPLETE") {
    if (setupState === "MISSING_CONFIG") locals.__setupConfigExists = false;
    return await resolve(event);
  }

  // 🛡️ Ensure CSRF token established (Skip for Bearer auth to avoid overhead)
  const authHeader = event.request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    // Reuse isSecure computed at function top — no need to recompute
    ensureCsrfToken(cookies, isSecure);
  }

  // 🚀 UNIVERSAL TURBO AUTH: After CSRF establishment on mutations, check if session is warm
  if (turboSessionId) {
    const turboCtx = getTurboAuthContext(turboSessionId);
    if (
      turboCtx &&
      Date.now() < turboCtx.expiresAt &&
      turboCtx.mfaPolicyKnown === true &&
      (turboCtx.mfaSatisfied ??
        validateSessionMfaRequirement(turboCtx.user, turboCtx.roles, turboCtx.amr)) &&
      !isSurfaceStepUp(event.request.headers.get("user-agent"), turboCtx.boundUserAgent)
    ) {
      return await applyWarmTurboSession(turboCtx, turboSessionId);
    }
  }

  // Ensure DB is initialized to at least CORE phase
  if (!isDbConnected()) {
    await getDbInitPromise(false, "CORE");
  }

  const isSystemUser = locals.user?._id === "system";
  if (isSystemUser) return resolve(event);

  // 🚀 REUSE UPSTREAM VALIDATED USER: If handleTurboPipeline or test bypass already validated this user
  if (locals.user && locals.user._id) {
    if (!locals.session_id && turboSessionId) {
      locals.session_id = turboSessionId as DatabaseId;
    }
    if (!locals.permissions) {
      locals.permissions = locals.user.permissions || [];
    }
    if (!(locals as any).roles) {
      (locals as any).roles = [(locals.user as any).role || "user"];
    }
    const { multiTenant, isDemoMode } = getCachedSettings();
    const tenantIsolation = multiTenant || isDemoMode;
    const testMode = resolveTestMode(process.env);
    const explicitTestTenant = testMode ? event.request.headers.get("x-test-tenant-id") : null;
    if (
      isDemoMode &&
      !locals.tenantId &&
      !(locals.user as { tenantId?: unknown }).tenantId &&
      explicitTestTenant !== "null" &&
      dbAdapter
    ) {
      await handleDemoTenantAssignment(event, true);
    }
    // 🔒 Tenant fail-closed: user is already validated upstream, but the tenant
    // may still be unresolved — never serve a tenant-owned namespace without one.
    assertTenantRequiredForApiPath(event.request.method, url.pathname, locals.tenantId ?? null);
    if (dbAdapter) {
      const bound = bindRequestDbAdapter(
        dbAdapter,
        (locals.tenantId as DatabaseId | null | undefined) ?? null,
        tenantIsolation || testMode,
      );
      locals.dbAdapter = bound.dbAdapter as any;
      locals.dbAdapterUnscoped = bound.dbAdapterUnscoped;
      const tenantP = applyAdapterTenantContext(bound.dbAdapterUnscoped, locals.tenantId ?? null);
      if (tenantP) await tenantP;
    } else {
      locals.dbAdapter = dbAdapter;
      locals.dbAdapterUnscoped = dbAdapter;
    }
    return await resolve(event);
  }

  try {
    // Raw adapter first; re-bound after tenant resolution (forTenant inject).
    locals.dbAdapter = dbAdapter;
    locals.dbAdapterUnscoped = dbAdapter;
    if (!dbAdapter) return await resolve(event);

    const { multiTenant, isDemoMode } = getCachedSettings();
    const tenantIsolation = multiTenant || isDemoMode;

    if (tenantIsolation) {
      if (isDemoMode) {
        await handleDemoTenantAssignment(event, false);
      } else {
        locals.tenantId = getTenantIdFromHostname(url.hostname, true) as DatabaseId;
      }
    }
    // Single-tenant requests must keep locals.tenantId unset (`null`/`undefined`),
    // even when `x-test-worker-index` is present for DB-worker isolation.
    // Multi-tenant isolation tests opt in explicitly via `x-test-tenant-id` below.

    // TEST_MODE: allow black-box multi-tenant isolation tests without flipping
    // MULTI_TENANT for the whole process. Requires the per-request test secret;
    // a bare process flag must not let any client pick its tenant.
    const testMode = isTestBypassRequest(event);
    if (testMode) {
      const explicitTenant = event.request.headers.get("x-test-tenant-id");
      if (explicitTenant && explicitTenant.length > 0 && explicitTenant !== "null") {
        locals.tenantId = explicitTenant as DatabaseId;
      }
    }

    // 🛡️ Request-scoped tenant binding (early — refined after session/user load).
    // System/scheduler: use locals.dbAdapterUnscoped + withSystemScope(reason).
    // The tenant resolved before the session lookup is captured so the post-
    // user bind below is skipped when nothing changed (avoids a duplicate
    // tenant-injecting proxy wrap on every authenticated multi-tenant request).
    const preUserTenant = locals.tenantId as DatabaseId | null | undefined;
    {
      const bound = bindRequestDbAdapter(
        dbAdapter,
        locals.tenantId as DatabaseId,
        tenantIsolation || testMode,
      );
      locals.dbAdapter = bound.dbAdapter as any;
      locals.dbAdapterUnscoped = bound.dbAdapterUnscoped;
      const tenantP = applyAdapterTenantContext(bound.dbAdapterUnscoped, locals.tenantId ?? null);
      if (tenantP) await tenantP;
    }

    const authHeader = event.request.headers.get("Authorization");
    const apiKey = event.request.headers.get("x-api-key");
    const websiteToken = event.request.headers.get("x-website-token");

    const sessionId = stripCookies ? null : readSessionCookie(cookies, isSecure);

    // 🚀 ULTRA-FAST GUEST FAST PATH: No credentials at all on safe read request
    if (
      !sessionId &&
      !authHeader &&
      !apiKey &&
      !websiteToken &&
      (method === "GET" || method === "HEAD" || method === "OPTIONS")
    ) {
      const testSecret = event.request.headers.get("x-test-secret");
      const isPublicPath =
        url.pathname.startsWith("/api/collections") ||
        url.pathname.startsWith("/api/query") ||
        url.pathname.startsWith("/api/graphql") ||
        url.pathname.startsWith("/api/media");

      if (isPublicPath && !testSecret) {
        locals.user = {
          _id: "anonymous",
          email: "anonymous@svelty.local",
          username: "Anonymous Guest",
          role: "guest",
          permissions: [
            "collections:read",
            "api:collections",
            "api:media",
            "media:read",
            "graphql:read",
            "api:graphql",
          ],
          tenantId: locals.tenantId || null,
          isAnonymous: true,
        } as any;
        locals.permissions = [
          "collections:read",
          "api:collections",
          "api:media",
          "media:read",
          "graphql:read",
          "api:graphql",
        ];
        (locals as any).roles = ["guest"];
      } else {
        locals.user = null;
        locals.roles = [];
        locals.permissions = [];
      }
      return await resolve(event);
    }
    if (sessionId) {
      // 🛡️ Guard: wrap session validation in try-catch so malformed/invalid session
      // cookies don't crash the server (integration tests inject poisoned values).
      try {
        if (logger.isEnabled("debug")) {
          logger.debug(`[Auth] SESSION: ${sessionId.slice(0, 12)}... path=${event.url.pathname}`);
        }
        metricsService.incrementAuthValidations();
        if (!auth) {
          logger.warn(`[Auth] Auth service NOT initialized! (sessionId: ${sessionId})`);
          return await resolve(event);
        }

        const turboCtx = getTurboAuthContext(sessionId as string);
        let user: User | null = null;
        let resolution: SessionResolution = { status: "invalid" };
        if (turboCtx) {
          user = turboCtx.user;
          resolution = {
            status: "ok",
            user,
            amr: turboCtx.amr,
            mfaVerifiedAt: turboCtx.mfaVerifiedAt,
            // The turbo context's mask was compiled at `permRev`. Both travel
            // together: handing the mask to `locals` without its epoch would make
            // `can()` treat a mask compiled before a role change as fresh.
            permMask: turboCtx.permMask,
            permRev: turboCtx.permRev,
            risk: riskFromSurface(
              getClientIp(event),
              event.request.headers.get("user-agent"),
              turboCtx.boundIp,
              turboCtx.boundUserAgent,
            ),
            boundIp: turboCtx.boundIp,
            boundUserAgent: turboCtx.boundUserAgent,
          };
          locals.roles = turboCtx.roles;
        } else {
          resolution = await getUserFromSession(
            sessionId as string,
            locals.tenantId as DatabaseId,
            getClientIp(event),
            event.request.headers.get("user-agent") || "",
          );
          user = resolution.status === "ok" ? resolution.user : null;
        }
        logger.debug(
          `[Auth] getUserFromSession: ${user ? "FOUND " + maskEmail(user.email) + " (" + user.role + ")" : "NULL"} path=${event.url.pathname} tenantId=${locals.tenantId}`,
        );

        if (isDemoMode && !locals.tenantId && !user) {
          await handleDemoTenantAssignment(event, !!user);
          generateCsrfToken(cookies, isSecure);
        }

        if (user) {
          // --- NEW: Global Admin Exemption ---
          // Global admins (isAdmin AND no tenantId) are authorized to access
          // any tenant path. 🛡️ HARDENING: previously ANY user with a missing
          // tenantId (common after enabling multi-tenancy on an existing DB)
          // was treated as global admin — a privilege escalation. Now the role
          // must also be admin.
          const isGlobalAdmin = isAdmin(user) && (!user.tenantId || user.tenantId === null);
          if (
            locals.tenantId &&
            !isGlobalAdmin &&
            user.tenantId &&
            user.tenantId !== locals.tenantId
          ) {
            logger.warn(`[Auth] Tenant mismatch: local=${locals.tenantId}, user=${user.tenantId}`, {
              sessionId,
            });
            metricsService.incrementAuthFailures();
            clearAllSessionCookies(event);
            throw new AppError("Tenant isolation violation", 403, "FORBIDDEN_TENANT");
          }
          locals.user = user;
          locals.session_id = sessionId as DatabaseId;
          locals.sessionAmr = resolution.status === "ok" ? resolution.amr : undefined;
          locals.mfaVerifiedAt = resolution.status === "ok" ? resolution.mfaVerifiedAt : undefined;
          // Safe upgrade only: anonymous → this session. Never overwrite another
          // session's binding (a stale request must not undo a rotation).
          bindCsrfToSession(cookies, isSecure, sessionId);
          if (resolution.status === "ok") {
            locals.sessionRisk = resolution.risk;
            locals.sessionBoundIp = resolution.boundIp ?? undefined;
            locals.sessionBoundUserAgent = resolution.boundUserAgent ?? undefined;
          }
          locals.permissions = user.permissions || [];
          // Mask + the epoch it was compiled at, from the SAME resolution. `can()`
          // refuses to answer from a mask whose epoch is behind the live one, so
          // dropping the epoch here silently re-enabled the stale-mask path.
          const resolvedPermMask = resolution.status === "ok" ? resolution.permMask : undefined;
          const resolvedPermRev = resolution.status === "ok" ? resolution.permRev : undefined;
          locals.permMask = resolvedPermMask;
          locals.permRev = resolvedPermRev;
          // Note: the layout user cache (`layout:user:<id>`) is owned by
          // getFreshLayoutUser(), which re-reads the user from the DB at most once
          // per TTL. A per-request write here kept that entry permanently warm and
          // silently disabled the re-read (avatar/role edits from other admins
          // never surfaced).
          if (sessionId && resolution.status === "ok") {
            rememberTurboSessionSurface(
              sessionId as string,
              resolution.boundIp,
              resolution.boundUserAgent,
            );
          }
          // Prefer host/header tenant; if only user.tenantId is set, bind that for tenant isolation/test mode.
          if ((tenantIsolation || testMode) && !locals.tenantId && user.tenantId) {
            locals.tenantId = user.tenantId as DatabaseId;
          }
          // Authenticated demo sessions whose 60-min demo cookie expired still
          // need a bound tenant workspace when user.tenantId is null (global admin).
          if (isDemoMode && !locals.tenantId) {
            await handleDemoTenantAssignment(event, true);
          } else if (multiTenant && !locals.tenantId) {
            locals.tenantId = getTenantIdFromHostname(url.hostname, true) as DatabaseId;
          }
          if (!turboCtx && sessionId) {
            setTurboAuthContext(
              sessionId as string,
              user,
              (locals as any).roles || [],
              // Never cache a null tenant while the user owns one in tenant-isolated
              // (multi-tenant or demo) or test mode — a warm turbo hit would otherwise
              // serve the whole session tenantless. In single-tenant mode, keep tenantId null.
              tenantIsolation || testMode ? locals.tenantId || user.tenantId || null : null,
              undefined,
              undefined,
              resolution.status === "ok"
                ? {
                    amr: resolution.amr,
                    mfaVerifiedAt: resolution.mfaVerifiedAt,
                    // The session branch has not loaded the full role list yet;
                    // handleAuthorization flips this to true on the same request.
                    mfaPolicyKnown:
                      ((locals as any).roles?.length ?? 0) > 0 ||
                      isAdmin(user) ||
                      (user as { role?: string }).role === "admin",
                  }
                : undefined,
            );
          }
          // Re-bind only when the tenant changed during user resolution (e.g.
          // hostname had no tenant and the user's tenantId was adopted). The
          // common case — hostname tenant == user tenant — keeps the first
          // binding and skips a redundant proxy wrap.
          if (
            (tenantIsolation || testMode) &&
            locals.tenantId &&
            locals.tenantId !== preUserTenant
          ) {
            const bound = bindRequestDbAdapter(
              locals.dbAdapterUnscoped || dbAdapter,
              locals.tenantId as DatabaseId,
              true,
            );
            locals.dbAdapter = bound.dbAdapter as any;
            const tenantP = applyAdapterTenantContext(
              bound.dbAdapterUnscoped,
              locals.tenantId ?? null,
            );
            if (tenantP) await tenantP;
          }
          await handleSessionRotation(event, user, sessionId);
        } else if (resolution.status === "invalid") {
          // A preload/navigation pair can race the 15-minute rotation: the loser
          // still carries the old cookie, whose row was just retired. Clearing the
          // cookie here wiped the successor the rotation had just written, so the
          // browser was signed out. Hand back the successor instead — the request
          // stays anonymous, but the next one authenticates and the login
          // redirect bounces straight back.
          const rotatedTo = recentRotations.get(sessionId);
          if (rotatedTo && Date.now() - rotatedTo.at < ROTATION_GRACE_MS) {
            event.cookies.set(cookieName, rotatedTo.id, {
              path: isSecure ? "/" : getCookiePath(),
              httpOnly: true,
              secure: isSecure,
              sameSite: isSecure ? "strict" : "lax",
              maxAge: 60 * 60 * 24 * 30,
            });
            logger.debug(
              `[Auth] Stale cookie after rotation — re-issued successor ${rotatedTo.id.slice(0, 12)}...`,
            );
          } else {
            logger.warn(`[Auth] Invalid session or user not found: ${sessionId}`, {
              cookieName,
              hasSession: !!sessionId,
              authInitialized: !!auth,
              tenantId: locals.tenantId,
            });
            metricsService.incrementAuthFailures();
            // Returning user: a session cookie was present but is no longer valid → this browser has
            // signed in before. Flag it (the login page defaults to the Sign In form) before deleting
            // the dead cookie.
            (locals as any).returningUser = true;
            // Delete ALL session cookie variants — the incoming cookie may be
            // __Secure-/__Host-prefixed while cookieName resolved to a different
            // variant; leaving it behind creates an infinite invalid-cookie loop.
            clearAllSessionCookies(event);
            if (isDemoMode && !locals.tenantId) {
              await handleDemoTenantAssignment(event, false);
            }
          }
        } else {
          // Transient (DB blip / in-flight coalesce): keep the cookie so the user
          // is NOT logged out by a momentary failure. Stay unauthenticated for
          // this request; the next request re-validates.
          logger.debug(
            `[Auth] Session validation transient (cookie kept): ${sessionId.slice(0, 12)}...`,
          );
        }
      } catch (err: unknown) {
        // Intentional security failures (tenant isolation, etc.) must surface as
        // 403/AppError — never soft-convert them into anonymous 200s.
        if (isAppError(err)) throw err;

        // 🛡️ Hardened: unexpected validation crashes (malformed cookie, DB blip,
        // service unavailable) are non-fatal. Log, clear the bad cookie, and
        // continue as unauthenticated rather than crashing the request.
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(
          `[Auth] Session validation failed for ${sessionId?.slice(0, 12) || "unknown"}: ${message}`,
          {
            cookieName,
            error: message,
            tenantId: locals.tenantId,
          },
        );
        metricsService.incrementAuthFailures();
        (locals as any).returningUser = true;
        clearAllSessionCookies(event);
      }
    } else {
      if (logger.isEnabled("debug")) {
        logger.debug(`[Auth] NO cookie found. path=${event.url.pathname} cookieName=${cookieName}`);
      }
    }

    // 3. API Token Authentication (Bearer) - Hardened for 2026 Retro-compatibility
    if (!locals.user && authHeader?.startsWith("Bearer ")) {
      const tokenValue = authHeader.substring(7).trim();
      if (tokenValue) {
        if (isValidApiKeyFormat(tokenValue)) {
          // --- API Key Authentication (sck_...) ---
          const hash = hashApiKey(tokenValue);
          if (isApiKeyAuthNegativeHit(hash, locals.tenantId as DatabaseId)) {
            return await resolve(event);
          }

          const cachedKeyData = getApiKeyAuthCacheSync(hash, locals.tenantId as DatabaseId);

          if (cachedKeyData) {
            // 🛡️ The cache TTL is 60s, so revocation/expiry must be re-checked
            // on every hit — otherwise a key revoked after caching keeps working.
            const cachedExpiresAt = cachedKeyData.expiresAt;
            const cachedExpired =
              typeof cachedExpiresAt === "string" &&
              new Date(cachedExpiresAt).getTime() < Date.now();
            const cachedRevoked = cachedKeyData.revoked === true;
            const cachedTenantId = cachedKeyData.tenantId as DatabaseId | undefined;
            const cachedTenantMismatch =
              !!cachedTenantId &&
              !!locals.tenantId &&
              String(cachedTenantId) !== String(locals.tenantId);

            if (cachedExpired || cachedRevoked || cachedTenantMismatch) {
              logger.warn(
                `[Auth] Rejecting cached API Key (${
                  cachedExpired ? "expired" : cachedRevoked ? "revoked" : "tenant mismatch"
                })`,
              );
              metricsService.incrementAuthFailures();
              const cachedKeyId = String(cachedKeyData.user._id ?? "").replace("apikey:", "");
              if (cachedKeyId) {
                void invalidateApiKeyAuth(cachedKeyId, locals.tenantId as DatabaseId, hash).catch(
                  (err: unknown) =>
                    logger.warn(
                      `[Auth] Failed to invalidate cached API Key: ${
                        err instanceof Error ? err.message : String(err)
                      }`,
                    ),
                );
              }
              // Fail closed: never fall through to the DB after a cached reject.
              return apiKeyAuthFailure(
                cachedExpired
                  ? "API key expired"
                  : cachedRevoked
                    ? "API key revoked"
                    : "API key tenant mismatch",
              );
            }

            if (!isApiKeyScopeAllowed(cachedKeyData.user.scopes, method, event.url.pathname)) {
              logger.warn(
                `[Auth] API Key scope denied: ${String(cachedKeyData.user.username ?? "unknown")} (${method})`,
              );
              metricsService.incrementAuthFailures();
              throw new AppError(
                "API key scope does not permit this request",
                403,
                "API_KEY_SCOPE_DENIED",
              );
            }

            locals.user = cachedKeyData.user as unknown as User;
            locals.permissions = cachedKeyData.user.permissions as string[];
            locals.tenantId = (cachedKeyData.tenantId as DatabaseId) || locals.tenantId;
            logger.debug(`[Auth] Authenticated via API Key (Cache Hit)`);

            // Batched usage statistics — aggregated in memory, flushed periodically.
            // getClientIp uses platform address only — never trust raw X-Forwarded-For
            const clientIp = getClientIp(event);
            recordApiKeyUsage(
              (cachedKeyData.user._id as string).replace("apikey:", ""),
              clientIp,
              locals.tenantId,
            );
          } else {
            metricsService.incrementAuthValidations();
            let res: any = null;
            try {
              res = await dbAdapter.auth.getApiKey(hash, {
                tenantId: locals.tenantId,
              });
            } catch (err: any) {
              logger.warn(`[Auth] Error looking up API key: ${err?.message || err}`);
              res = { success: false, data: null };
            }
            if (res && res.success && res.data) {
              const apiKey = res.data;

              // 1. Expiry Check
              if (apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() < Date.now()) {
                logger.warn(`[Auth] API Key expired: ${apiKey.name}`);
                metricsService.incrementAuthFailures();
                return apiKeyAuthFailure("API key expired");
              } else if (apiKey.revoked) {
                logger.warn(`[Auth] API Key is revoked: ${apiKey.name}`);
                metricsService.incrementAuthFailures();
                return apiKeyAuthFailure("API key revoked");
              } else {
                // 2. Tenant Isolation Check
                if (apiKey.tenantId && locals.tenantId && apiKey.tenantId !== locals.tenantId) {
                  logger.warn(`[Auth] API Key tenant mismatch: ${apiKey.name}`);
                  metricsService.incrementAuthFailures();
                  return apiKeyAuthFailure("API key tenant mismatch");
                }

                // 3. Scope Check — an empty scope list keeps full-permission
                // behaviour for keys created before scopes were enforced.
                if (!isApiKeyScopeAllowed(apiKey.scopes, method, event.url.pathname)) {
                  logger.warn(`[Auth] API Key scope denied: ${apiKey.name} (${method})`);
                  metricsService.incrementAuthFailures();
                  throw new AppError(
                    "API key scope does not permit this request",
                    403,
                    "API_KEY_SCOPE_DENIED",
                  );
                }

                // 4. Construct virtual API user
                locals.user = {
                  _id: `apikey:${apiKey._id}`,
                  email: `apikey@api.local`,
                  username: apiKey.name,
                  role: "guest",
                  permissions: apiKey.permissions || [],
                  tenantId: apiKey.tenantId ?? (event.locals.tenantId as any),
                  isApiKey: true,
                  scopes: apiKey.scopes || [],
                } as any;

                locals.permissions = apiKey.permissions || [];
                locals.tenantId = (apiKey.tenantId as DatabaseId) || locals.tenantId;

                setApiKeyAuthCache(
                  hash,
                  {
                    user: locals.user as unknown as Record<string, unknown>,
                    tenantId: locals.tenantId as string,
                    expiresAt: apiKey.expiresAt ?? null,
                    revoked: apiKey.revoked === true,
                  },
                  String(apiKey._id),
                  locals.tenantId as DatabaseId,
                ).catch((err: any) => logger.warn(`Failed to cache API Key: ${err.message}`));

                // Batched usage statistics — aggregated in memory, flushed periodically.
                // getClientIp uses platform address only — never trust raw X-Forwarded-For
                const clientIp = getClientIp(event);
                recordApiKeyUsage(apiKey._id, clientIp, locals.tenantId);

                logger.debug(`[Auth] Authenticated via API Key: ${apiKey.name}`);
              }
            } else {
              recordApiKeyAuthMiss(hash, locals.tenantId as DatabaseId);
              metricsService.incrementAuthFailures();
              logger.warn(`[Auth] Invalid or non-existent API Key provided`);
            }
          }
        } else {
          // --- Website Token / Retro-compatibility token ---
          const tokenHash = hashCredentialSha256HexSync(tokenValue);
          if (isWebsiteTokenAuthNegativeHit(tokenHash, locals.tenantId as DatabaseId)) {
            return await resolve(event);
          }

          const cachedToken = getWebsiteTokenAuthCacheSync(
            tokenHash,
            locals.tenantId as DatabaseId,
          );

          const cachedTokenUsable =
            cachedToken &&
            cachedToken.revoked !== true &&
            !(cachedToken.expiresAt && new Date(cachedToken.expiresAt).getTime() <= Date.now());
          if (cachedTokenUsable) {
            locals.user = cachedToken.user as unknown as User;
            locals.permissions = cachedToken.user.permissions as string[];
            locals.tenantId = (cachedToken.tenantId as DatabaseId) || locals.tenantId;
            logger.debug(`[Auth] Authenticated via API Token (Cache Hit)`);
          } else {
            metricsService.incrementAuthValidations();
            const res = await dbAdapter.system.websiteTokens.getByTokenHash(tokenHash, {
              tenantId: locals.tenantId as DatabaseId,
              // Auth bootstrap: allow lookup when tenant not yet resolved (single-tenant)
              ...(locals.tenantId ? {} : withSystemScope("auth-bootstrap")),
            });

            if (res.success && res.data) {
              const token = res.data;

              // 1. Expiry Check
              if (token.expiresAt && new Date(token.expiresAt).getTime() < Date.now()) {
                logger.warn(`[Auth] API Token expired: ${token.name}`);
                metricsService.incrementAuthFailures();
              } else {
                // 2. Normalization (Retro-compatibility)
                // If type is missing, normalize to 'content-api'
                const tokenType = token.type || "content-api";

                // 3. Tenant Isolation Check
                if (token.tenantId && locals.tenantId && token.tenantId !== locals.tenantId) {
                  logger.warn(`[Auth] API Token tenant mismatch: ${token.name}`);
                  metricsService.incrementAuthFailures();
                  return await resolve(event);
                }

                // 4. Orphaned check & Virtual User building
                locals.user = {
                  _id: `token:${token._id}`,
                  email: `token@api.local`,
                  username: token.name,
                  role: tokenType === "admin-api" ? "admin" : "guest",
                  permissions: token.permissions || [],
                  tenantId: token.tenantId ?? (event.locals.tenantId as any),
                  isApiToken: true,
                } as any;

                locals.permissions = token.permissions || [];
                locals.tenantId = (token.tenantId as DatabaseId) || locals.tenantId;

                setWebsiteTokenAuthCache(
                  tokenHash,
                  {
                    user: locals.user as unknown as Record<string, unknown>,
                    tenantId: locals.tenantId as string,
                    expiresAt: token.expiresAt ?? null,
                    revoked: (token as { revoked?: boolean }).revoked === true,
                  },
                  String(token._id),
                  locals.tenantId as DatabaseId,
                ).catch((err: any) => logger.warn(`Failed to cache API token: ${err.message}`));

                logger.debug(`[Auth] Authenticated via API Token: ${token.name} (${tokenType})`);
              }
            } else {
              recordWebsiteTokenAuthMiss(tokenHash, locals.tenantId as DatabaseId);
              metricsService.incrementAuthFailures();
              logger.warn(`[Auth] Invalid or non-existent API Token provided`);
            }
          }
        }
      }
    }

    // Ephemeral Guest Authentication for public API endpoints
    const hasAuthAttempt =
      !!authHeader || (!stripCookies && !!readSessionCookie(cookies, isSecure));

    // Skip ephemeral guest creation for test-mode requests — they should hit the real 401 path
    const testSecret = event.request.headers.get("x-test-secret");
    if (!locals.user && !hasAuthAttempt && !testSecret) {
      const isPublicPath =
        url.pathname.startsWith("/api/collections") ||
        url.pathname.startsWith("/api/query") ||
        url.pathname.startsWith("/api/graphql") ||
        url.pathname.startsWith("/api/media");

      const isAllowedMethod =
        event.request.method === "GET" ||
        event.request.method === "OPTIONS" ||
        (event.request.method === "POST" && url.pathname === "/api/graphql");

      if (isPublicPath && isAllowedMethod) {
        locals.user = {
          _id: "anonymous",
          email: "anonymous@svelty.local",
          username: "Anonymous Guest",
          role: "guest",
          permissions: [
            "collections:read",
            "api:collections",
            "api:media",
            "media:read",
            "graphql:read",
            "api:graphql",
          ],
          tenantId: locals.tenantId || null,
          isAnonymous: true,
        } as any;
        locals.permissions = [
          "collections:read",
          "api:collections",
          "api:media",
          "media:read",
          "graphql:read",
          "api:graphql",
        ];
      }
    }

    // 🔒 Tenant fail-closed (session-validation boundary): a valid session that
    // resolved no tenant must not serve a tenant-owned API namespace while
    // MULTI_TENANT is on — the handler would query the global layer. Single-tenant
    // mode, non-/api paths, OPTIONS preflight and the global/system namespaces are
    // unaffected (one cached-flag read, no allocation).
    assertTenantRequiredForApiPath(
      event.request.method,
      url.pathname,
      locals.tenantId as string | null,
    );

    return await runWithContext(
      {
        tenantId: locals.tenantId as DatabaseId | null,
        userId: locals.user?._id as DatabaseId | null,
        permissions: locals.permissions,
        requestId: locals.requestId,
      },
      async () => {
        // Full async tree can use getRequestDbAdapter() when tenant-bound.
        const bound = locals.dbAdapter as any;
        if (bound && typeof bound === "object" && "boundTenantId" in bound) {
          return runWithTenantAdapter(bound, () => resolve(event));
        }
        return resolve(event);
      },
    );
  } catch (err) {
    if (url.pathname.startsWith("/api/")) return handleApiError(err, event);
    if (err instanceof AppError) throw error(err.status, err.message);
    throw err;
  }
};

// --- UTILITY EXPORTS ---

/**
 * Delete every session-cookie variant. The cookie that supplied the sessionId
 * may be __Secure-/__Host-prefixed while the configured name resolved to a
 * different variant — deleting only one leaves the invalid cookie behind and
 * the browser re-sends it on every request (infinite invalid-cookie loop).
 */
function clearAllSessionCookies(event: RequestEvent) {
  clearCookiesHelper(event.cookies, getCookiePath());
}

export function invalidateSessionCache(sessionId: string, tenantId?: DatabaseId | null): void {
  // Every in-memory tier is keyed by tenant + id; without a tenant the id is
  // dropped from all namespaces (see `deleteSessionEntries`).
  deleteSessionEntries(sessionCache, sessionId, tenantId);
  deleteSessionEntries(lastRefreshAttempt, sessionId, tenantId);
  deleteSessionEntries(lastRotationAttempt, sessionId, tenantId);
  deleteSessionEntries(lastAnomalyLog, sessionId, tenantId);
  deleteSessionEntries(negativeSessionCache, sessionId, tenantId);

  // 🚀 Turbo GET: Also invalidate the auth context cache so a revoked
  // session can't access cached API responses within the TTL window.
  invalidateTurboAuthContext(sessionId);

  // Invalidate global SessionStore
  getSessionManagerLazy()
    .then((mod) => {
      const store = mod.getDefaultSessionStore();
      if (store && typeof store.delete === "function") {
        store.delete(sessionId as DatabaseId).catch(() => {});
      }
    })
    .catch(() => {});

  const cacheKey = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
  cacheService.delete(cacheKey, tenantId ?? undefined).catch(() => {});
}

/**
 * Clear every in-memory session layer (LRU, refresh/rotation timers, anomaly
 * cooldowns, negative cache, cached tenancy flags). Used by tests and the
 * testing-API reset to restore a clean auth state.
 */
export function clearAllSessionCaches(): void {
  sessionCache.clear();
  turboAuthCache.clear();
  lastRefreshAttempt.clear();
  lastRotationAttempt.clear();
  lastAnomalyLog.clear();
  negativeSessionCache.clear();
  resetMultiTenantCache();
}

/**
 * Drop every cached session + turbo-auth context belonging to a user.
 * Profile edits (username/email/avatar) must be visible on the next reload;
 * cached user snapshots in the session LRU would otherwise serve the old
 * values for up to the session cache TTL.
 */
export function invalidateUserSessionCaches(userId: string): void {
  const id = String(userId);
  for (const [cacheKey, entry] of sessionCache.entries()) {
    if (String(entry.user?._id ?? entry.user?.id ?? "") !== id) continue;
    const sessionId = entry.sessionId ?? cacheKey.slice(cacheKey.indexOf(":") + 1);
    const entryTenant = entry.tenantId ?? null;
    sessionCache.delete(cacheKey);
    deleteSessionEntries(lastRefreshAttempt, sessionId, entryTenant);
    deleteSessionEntries(lastRotationAttempt, sessionId, entryTenant);
    deleteSessionEntries(lastAnomalyLog, sessionId, entryTenant);
    deleteSessionEntries(negativeSessionCache, sessionId, entryTenant);
    // Turbo GET serves cached responses via the per-session auth context —
    // drop it too or a warm context keeps serving the stale user.
    invalidateTurboAuthContext(sessionId);
  }
}

/**
 * Prime the in-memory session cache AND turbo-auth in one shot.
 * Login/OIDC/setup used to only warm the session LRU — the first collection
 * create then missed the warm write lane and paid the full API_WRITE sequence.
 * Turbo is filled with the credential-free user snapshot; roles stay empty
 * here (handleAuthorization hydrates on miss). Write lane only needs isAdmin.
 */
export function primeSessionMemoryCache(
  sessionId: string,
  user: User,
  tenantId?: DatabaseId | null,
  amr?: string[],
  mfaVerifiedAt?: string,
  roles?: Role[],
): void {
  const resolvedTenant = tenantId ?? (user as User).tenantId ?? null;
  // Targeted negative-entry removal (the session is now known-valid) — never
  // clear the whole negative cache for one session.
  deleteSessionEntries(negativeSessionCache, sessionId, resolvedTenant);
  // Credential-free snapshot — the in-memory cache must never hold password
  // hashes, TOTP secrets, backup codes, or reset/refresh tokens.
  const safeUser = toSafeSessionUser(user);
  const entry: SessionCacheEntry = {
    user: safeUser,
    timestamp: Date.now(),
    issuedAtMs: Date.now(),
    amr,
    mfaVerifiedAt,
  };
  setSessionInCache(sessionId, entry, resolvedTenant);
  const safeRoles = roles ?? [];
  const userAdmin = isAdmin(safeUser) || (safeUser as { role?: string }).role === "admin";
  setTurboAuthContext(sessionId, safeUser, safeRoles, resolvedTenant, undefined, undefined, {
    amr,
    mfaVerifiedAt,
    mfaPolicyKnown: safeRoles.length > 0 || userAdmin,
  });
}
