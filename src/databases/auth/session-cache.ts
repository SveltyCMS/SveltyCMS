/**
 * @file src/databases/auth/session-cache.ts
 * @description In-memory and distributed session cache coordination for authentication.
 *
 * Owns the tenant-keyed in-memory session LRU, negative-hit cache, rotation/refresh
 * cooldown maps, and write-through helpers shared by the authentication hook, auth
 * service, SDK namespaces, and API handlers without coupling callers to the SvelteKit
 * hook middleware.
 *
 * Features:
 * - Tenant-scoped composite keys (`<tenantId>:<sessionId>`) preventing cross-tenant hits
 * - Bounded LRU session cache (10,000 entries) with TTL eviction and periodic cleanup
 * - Deterministic negative session cache (zero false positives)
 * - Sync session peeker hook (`Symbol.for("svelty.session.peeker")`) for rate limiting
 * - Write-through priming (`primeSessionMemoryCache`), surface adoption (`adoptSessionSurface`),
 *   and targeted/user/full invalidation (`invalidateSessionCache`, `invalidateUserSessionCaches`,
 *   `clearAllSessionCaches`)
 */

import type { DatabaseId, ISODateString } from "@src/content/types";
import { hasInteractiveMfaAmr } from "@src/databases/auth/mfa-policy";
import { toSafeSessionUser } from "@src/databases/auth/session-user";
import type { Role, User } from "@src/databases/auth/types";
import { nowISODateString } from "@utils/date";
import { cacheService, SESSION_CACHE_TTL_MS } from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import {
  invalidateTurboAuthContext,
  rememberTurboSessionSurface,
  setTurboAuthContext,
  turboAuthCache,
} from "@src/hooks/handle-turbo-get";
import { lazyModule } from "@utils/lazy-module";
import { logger } from "@utils/logger";
import { resetMultiTenantCache } from "@utils/tenant-isolation.server";

const getSessionManagerLazy = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/auth/session-manager"),
);

export interface SessionCacheEntry {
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

const MAX_SESSION_CACHE = 10_000;

/**
 * Session rotation interval — 15 minutes, per industry best practice.
 * Balances security (regular token refresh) with reduced database write impact.
 */
export const SESSION_ROTATION_INTERVAL_MS = 15 * 60 * 1000;

export const ROTATION_GRACE_MS = 2 * 60 * 1000;

/**
 * Cooldown for log-only session-context anomaly warnings (per session).
 * IP / user-agent drift is reported at most once per hour per session to keep
 * rotating-NAT / mobile-network noise out of the logs.
 */
export const SESSION_ANOMALY_LOG_COOLDOWN_MS = 60 * 60 * 1000;

// Bounded NEGATIVE session cache — an EXACT Map with TTL, never a Bloom
// filter: a Bloom false positive would randomly reject VALID sessions
// (users logged out by a probabilistic collision on the auth gate). The Map
// has deterministic zero-false-positive semantics with the same bounded memory.
const MAX_NEGATIVE_CACHE = 10_000;
const NEGATIVE_CACHE_TTL_MS = 60_000; // 1 minute negative-hit TTL

/**
 * Key for every in-memory, per-session structure.
 *
 * The session id is a client-supplied cookie value: two tenants can present the
 * same string. Keying these maps by the bare id let a request in tenant B read
 * the user snapshot cached for tenant A *before* the tenant-mismatch check ran.
 * The distributed cache key already carried the tenant; the local tiers now do
 * too.
 */
export function memSessionKey(sessionId: string, tenantId?: string | null): string {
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
export function deleteSessionEntries<T>(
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
export const lastRefreshAttempt = new Map<string, number>();
export const lastRotationAttempt = new Map<string, number>();

/**
 * Successor session id for sessions this process rotated a moment ago.
 * A request already in flight with the old cookie must NOT clear it: the
 * rotation response owns the new cookie, and clearing the stale variant
 * afterwards wiped the fresh session — the observed "random sign-out" when a
 * hover-preload and its navigation request race the 15-minute rotation.
 */
export const recentRotations = new Map<string, { id: string; at: number }>();
export const lastAnomalyLog = new Map<string, number>();
const negativeSessionCache = new Map<string, number>();

export function isNegativeSessionHit(sessionId: string, tenantId?: string | null): boolean {
  const key = memSessionKey(sessionId, tenantId);
  const expiry = negativeSessionCache.get(key);
  if (!expiry) return false;
  if (Date.now() > expiry) {
    negativeSessionCache.delete(key);
    return false;
  }
  return true;
}

export function addNegativeSessionHit(sessionId: string, tenantId?: string | null): void {
  if (negativeSessionCache.size >= MAX_NEGATIVE_CACHE) {
    const oldestKey = negativeSessionCache.keys().next().value;
    if (oldestKey) negativeSessionCache.delete(oldestKey);
  }
  negativeSessionCache.set(memSessionKey(sessionId, tenantId), Date.now() + NEGATIVE_CACHE_TTL_MS);
}

/**
 * Gets a session from the cache (LRU eviction, no WeakRef).
 */
export function getSessionFromCache(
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

// Zero-overhead sync session peeker hook for handleRateLimit adaptive user tiers.
// Tenant-aware: the caller supplies `event.locals.tenantId`, so the peek can only
// ever read the entry for that tenant (an id without a tenant reads the `global`
// namespace — never another tenant's snapshot).
const SESSION_PEEKER_KEY = Symbol.for("svelty.session.peeker");
(globalThis as Record<symbol, unknown>)[SESSION_PEEKER_KEY] = (
  sessionId: string,
  tenantId?: string | null,
) => {
  const entry = getSessionFromCache(sessionId, tenantId);
  return entry?.user ?? null;
};

/**
 * Sets a session in the cache with LRU eviction.
 */
export function setSessionInCache(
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

// Periodic cleanup — exactly one global timer, and the HMR dispose hook clears it
// so a reloaded module's old maps are not retained by the prior interval closure.
const SESSION_CLEANUP_KEY = "__svelty_session_cleanup__";
type SessionCleanupTimer = ReturnType<typeof setInterval>;
const globalScope = globalThis as Record<string, unknown>;

if (typeof globalThis !== "undefined" && typeof globalThis.setInterval === "function") {
  const existingTimer = globalScope[SESSION_CLEANUP_KEY] as SessionCleanupTimer | undefined;
  if (existingTimer) clearInterval(existingTimer);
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
  globalScope[SESSION_CLEANUP_KEY] = sessionCleanupTimer;
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      clearInterval(sessionCleanupTimer);
      if (globalScope[SESSION_CLEANUP_KEY] === sessionCleanupTimer) {
        delete globalScope[SESSION_CLEANUP_KEY];
      }
    });
  }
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

export function invalidateSessionCache(sessionId: string, tenantId?: DatabaseId | null): void {
  // Every in-memory tier is keyed by tenant + id; without a tenant the id is
  // dropped from all namespaces (see `deleteSessionEntries`).
  deleteSessionEntries(sessionCache, sessionId, tenantId);
  deleteSessionEntries(lastRefreshAttempt, sessionId, tenantId);
  deleteSessionEntries(lastRotationAttempt, sessionId, tenantId);
  deleteSessionEntries(lastAnomalyLog, sessionId, tenantId);
  deleteSessionEntries(negativeSessionCache, sessionId, tenantId);

  // Turbo GET: Also invalidate the auth context cache so a revoked
  // session can't access cached API responses within the TTL window.
  invalidateTurboAuthContext(sessionId);

  // Invalidate global SessionStore
  getSessionManagerLazy()
    .then((mod) => {
      const store = mod.getDefaultSessionStore();
      if (store && typeof store.delete === "function") {
        store.delete(sessionId as DatabaseId).catch(() => {
          logger.debug("[Auth] SessionStore delete failed during cache invalidation");
        });
      }
    })
    .catch(() => {
      logger.debug("[Auth] Session manager lazy load failed during cache invalidation");
    });

  const cacheKey = tenantId ? `session:${tenantId}:${sessionId}` : `session:${sessionId}`;
  cacheService.delete(cacheKey, tenantId ?? undefined).catch(() => {
    logger.debug("[Auth] Distributed cache delete failed during session invalidation");
  });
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
  recentRotations.clear();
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
  if (user.blocked) return;
  const resolvedTenant = tenantId ?? (user as User).tenantId ?? null;
  // Targeted negative-entry removal (the session is now known-valid) — never
  // clear the whole negative cache for one session.
  deleteSessionEntries(negativeSessionCache, sessionId, resolvedTenant);
  // Credential-free snapshot — the in-memory cache must never hold password
  // hashes, TOTP secrets, backup codes, or reset/refresh tokens.
  const safeUser = toSafeSessionUser(user);
  // Re-priming an existing session (e.g. profile update) must not silently
  // downgrade a proven MFA claim or invent one from enrollment.
  const existing = getSessionFromCache(sessionId, resolvedTenant);
  const effectiveAmr = amr ?? existing?.amr ?? ["pwd"];
  const effectiveMfaVerifiedAt =
    mfaVerifiedAt ??
    existing?.mfaVerifiedAt ??
    (hasInteractiveMfaAmr(effectiveAmr) ? (nowISODateString() as ISODateString) : undefined);
  const entry: SessionCacheEntry = {
    user: safeUser,
    timestamp: Date.now(),
    issuedAtMs: Date.now(),
    amr: effectiveAmr,
    ...(effectiveMfaVerifiedAt ? { mfaVerifiedAt: effectiveMfaVerifiedAt } : {}),
  };
  setSessionInCache(sessionId, entry, resolvedTenant);
  const safeRoles = roles ?? [];
  setTurboAuthContext(sessionId, safeUser, safeRoles, resolvedTenant, undefined, undefined, {
    amr: effectiveAmr,
    mfaVerifiedAt: effectiveMfaVerifiedAt,
    // A role catalog must actually be loaded before claiming the MFA policy is
    // known; an empty list (or admin claim alone) would skip role-mandated MFA.
    mfaPolicyKnown: safeRoles.length > 0,
  });
}
