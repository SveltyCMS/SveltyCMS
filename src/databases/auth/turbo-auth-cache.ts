/**
 * @file src/databases/auth/turbo-auth-cache.ts
 * @description Bounded in-memory turbo auth context cache with security-stamp and distributed revocation checks.
 *
 * Extracted from `src/hooks/handle-turbo-get.ts` so `session-cache.ts`, auth
 * services, SDK namespaces, and hooks can prime, read, and invalidate turbo
 * auth contexts without non-hook modules importing SvelteKit hook middleware.
 *
 * Features:
 * - Bounded LRU `turboAuthCache` (5,000 entries) with sliding TTL + 15-minute absolute cap
 * - Monotonic per-user security stamps (`bumpSecurityStamp` / `getSecurityStamp`)
 * - Pre-evaluated MFA satisfaction and permission bitmask epoch tracking
 * - Automatic registration with distributed revocation hooks (`registerTurboCacheEvictHooks`)
 */

import type { User, Role } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";
import { isAdmin } from "@src/databases/auth/constants";
import {
  getRoleBitsetVersion,
  invalidateRoleBitsetsGlobally,
} from "@src/databases/auth/permission-bitmask";
import { getCallerRoles, validateSessionMfaRequirement } from "@src/databases/auth/permissions";
import { isSessionRevoked } from "@src/databases/auth/revocation-epoch";
import {
  isDistributedSessionRevokedSync,
  registerTurboCacheEvictHooks,
} from "@src/databases/auth/revocation-publish.server";
import type { SessionRiskAction } from "@src/databases/auth/session-user";
import {
  cacheService,
  USER_COUNT_CACHE_TTL_MS,
  USER_COUNT_CACHE_TTL_S,
  USER_PERM_CACHE_TTL_MS,
  USER_PERM_CACHE_TTL_S,
} from "@src/databases/cache/cache-service";
import { CacheCategory } from "@src/databases/cache/types";
import { auth, dbAdapter } from "@src/databases/db";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { testWorkerContext } from "@utils/test-worker-context";
import { seedRoleTiers } from "@utils/rate-limit/role-tiers";
import { FastLRU } from "@utils/native-utils";

export interface TurboAuthContext {
  user: User;
  roles: Role[];
  /** Narrowed roles the caller actually holds (derived once when the context is primed). */
  callerRoles: Role[];
  tenantId: DatabaseId | null;
  expiresAt: number;
  /** Timestamp (ms) when this session snapshot was first minted into turboAuthCache. */
  issuedAtMs: number;
  /** Absolute maximum lifetime cap (ms) so sliding TTL cannot outlive periodic re-auth. */
  maxExpiresAt: number;
  /** Monotonic security stamp for instant revocation on logout/password/role changes. */
  securityStamp?: number;
  permMask?: bigint;
  /** IP captured with the session. Absent until the auth hook has seen the row. */
  boundIp?: string | null;
  /** User-agent captured with the session. A later change steps mutations up. */
  boundUserAgent?: string | null;
  /** RFC 8176 authentication method references for the session (e.g. ["pwd", "mfa"]). */
  amr?: string[];
  /** ISO timestamp of the interactive second factor, when one was completed. */
  mfaVerifiedAt?: string;
  /**
   * True once the full authorization hook has loaded the caller's roles for
   * this context. A login-primed context starts with `roles: []`; without this
   * marker an empty role list would look like "no MFA required" instead of
   * "role policy not loaded yet".
   */
  mfaPolicyKnown?: boolean;
  /** Last computed surface risk; consumers may recompute per request instead. */
  risk?: SessionRiskAction;
  /**
   * Role/permission epoch this context was compiled at.
   *
   * Turbo consumers (fast lanes) authorize from `permMask` without running the
   * auth pipeline, so a role edit would otherwise keep serving the old grants
   * for the whole sliding TTL. `isPermissionBitsetStale()` compares this value
   * against the live epoch and forces a fall-through to the pipeline instead.
   */
  permRev?: number;
  /** Pre-calculated hot identity attributes for zero-allocation turbo fast lanes */
  isAdmin: boolean;
  userId: string | null;
  userSegment: string;
  role?: string;
  /** Pre-evaluated MFA satisfaction (`mfaPolicyKnown === true && validateSessionMfaRequirement(...)`). */
  mfaSatisfied?: boolean;
}

declare const __IS_BENCHMARK__: boolean | undefined;

export const turboAuthCache = new Map<string, TurboAuthContext>();
const TURBO_AUTH_CACHE_MAX = 5000;
const userSecurityStamps = new Map<string, number>();

/**
 * Returns the current monotonic security stamp for a user (0 if never bumped).
 */
export function getSecurityStamp(userId: string | null | undefined): number {
  if (userSecurityStamps.size === 0 || !userId) return 0;
  return userSecurityStamps.get(userId) ?? 0;
}

/**
 * Increments a user's security stamp for instant session-cache revocation
 * on logout, password reset, or role changes.
 */
export function bumpSecurityStamp(userId: string | null | undefined): number {
  if (!userId) return 0;
  const next = (userSecurityStamps.get(userId) ?? 0) + 1;
  userSecurityStamps.set(userId, next);
  return next;
}

// 🚀 TURBO AUTH CACHE: Fixed 25s TTL keyed by sessionId + securityStamp.
// Compile-time __IS_BENCHMARK__ is false in plain production builds so Rollup
// strips the 15m benchmark TTL completely, while harness builds (COMPILE_ALL_ADAPTERS=true)
// still honor runtime BENCHMARK=true so long benchmark runs don't expire at 25s.
const isBenchmarkRuntime =
  (typeof __IS_BENCHMARK__ !== "undefined" ? __IS_BENCHMARK__ : true) &&
  typeof process !== "undefined" &&
  process.env.BENCHMARK === "true";
const TURBO_AUTH_TTL_MS = isBenchmarkRuntime ? 15 * 60_000 : 25_000;
const TURBO_AUTH_MAX_LIFETIME_MS = 15 * 60_000;

export function setTurboAuthContext(
  sessionId: string,
  user: User,
  roles: Role[],
  tenantId: DatabaseId | null,
  permMask?: bigint,
  permRev?: number,
  auth?: { amr?: string[]; mfaVerifiedAt?: string; mfaPolicyKnown?: boolean },
  callerRoles?: Role[],
): void {
  const previous = turboAuthCache.get(sessionId);
  if (previous) {
    turboAuthCache.delete(sessionId);
  } else if (turboAuthCache.size >= TURBO_AUTH_CACHE_MAX) {
    const firstKey = turboAuthCache.keys().next().value;
    if (firstKey) turboAuthCache.delete(firstKey);
  }

  const userId = user?._id || (user as unknown as { id?: string })?.id || null;
  const userSegment = userId ? `u:${String(userId)}` : "anon";
  const userAdmin = isAdmin(user);
  const role =
    typeof (user as { role?: unknown })?.role === "string"
      ? (user as { role: string }).role
      : undefined;
  const now = Date.now();
  const issuedAtMs = previous?.issuedAtMs ?? now;
  const effectiveAmr = auth?.amr ?? previous?.amr;
  const effectiveMfaPolicyKnown = auth?.mfaPolicyKnown ?? previous?.mfaPolicyKnown ?? true;
  const mfaSatisfied =
    effectiveMfaPolicyKnown === true && validateSessionMfaRequirement(user, roles, effectiveAmr);

  turboAuthCache.set(sessionId, {
    user,
    roles,
    callerRoles: callerRoles ?? getCallerRoles(user, roles),
    tenantId,
    expiresAt: now + TURBO_AUTH_TTL_MS,
    issuedAtMs,
    maxExpiresAt: issuedAtMs + TURBO_AUTH_MAX_LIFETIME_MS,
    securityStamp: getSecurityStamp(userId),
    permMask,
    permRev: permRev ?? getRoleBitsetVersion(),
    amr: effectiveAmr,
    mfaVerifiedAt: auth?.mfaVerifiedAt ?? previous?.mfaVerifiedAt,
    // Callers that prime before the role policy is loaded (login / session
    // prime) pass `mfaPolicyKnown: false` explicitly. The authorization hook
    // passes true after loading the role list; an omitted marker (direct
    // low-level callers) assumes the policy is known.
    mfaPolicyKnown: effectiveMfaPolicyKnown,
    mfaSatisfied,
    boundIp: previous?.boundIp,
    boundUserAgent: previous?.boundUserAgent,
    isAdmin: userAdmin,
    userId,
    userSegment,
    role,
  });
}

/** Attach the session's original IP and user-agent without rebuilding the context. */
export function rememberTurboSessionSurface(
  sessionId: string,
  ip?: string | null,
  userAgent?: string | null,
): void {
  const ctx = turboAuthCache.get(sessionId);
  if (!ctx) return;
  if (ip) ctx.boundIp = ip;
  if (userAgent) ctx.boundUserAgent = userAgent;
}

export function getTurboAuthContext(sessionId: string): TurboAuthContext | null {
  const ctx = turboAuthCache.get(sessionId);
  if (!ctx) return null;

  const now = Date.now();
  if (
    now > ctx.expiresAt ||
    now > ctx.maxExpiresAt ||
    (ctx.securityStamp !== undefined && ctx.securityStamp !== getSecurityStamp(ctx.userId)) ||
    isSessionRevoked(ctx.issuedAtMs, ctx.userId ?? undefined, ctx.tenantId) ||
    isDistributedSessionRevokedSync(ctx.issuedAtMs, ctx.userId, ctx.tenantId)
  ) {
    turboAuthCache.delete(sessionId);
    return null;
  }

  if (turboAuthCache.size >= TURBO_AUTH_CACHE_MAX * 0.8) {
    turboAuthCache.delete(sessionId);
    turboAuthCache.set(sessionId, ctx);
  }
  return ctx;
}

export function invalidateTurboAuthContext(sessionId: string): void {
  turboAuthCache.delete(sessionId);
}

export function clearTurboAuthCache(): void {
  turboAuthCache.clear();
  userSecurityStamps.clear();
}

/**
 * Invalidate all turbo-auth cache entries for a specific user.
 * Called when roles change or the user is blocked/deleted/unblocked
 * so privilege changes take effect immediately without waiting for TTL expiry.
 */
export function invalidateTurboAuthForUser(userId: string): void {
  bumpSecurityStamp(userId);
  for (const [key, ctx] of turboAuthCache.entries()) {
    if (ctx.user?._id === userId || (ctx.user as unknown as { id?: string })?.id === userId) {
      turboAuthCache.delete(key);
    }
  }
}

export function invalidateTurboAuthForTenant(tenantId: string): void {
  if (!tenantId) return;
  for (const [key, ctx] of turboAuthCache.entries()) {
    if (ctx.tenantId === tenantId || ctx.user?.tenantId === tenantId) {
      turboAuthCache.delete(key);
    }
  }
}

registerTurboCacheEvictHooks({
  clear: clearTurboAuthCache,
  evictUser: invalidateTurboAuthForUser,
  evictTenant: invalidateTurboAuthForTenant,
});

// ─── Authorization Cache (merged from authorization-cache.ts) ───────────────

const IS_BUN_TEST = Boolean(process?.env?.BUN_TEST);
const MAX_CACHE_ENTRIES = 5000;

const userCountCache = new FastLRU<string, { count: number; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});
const rolesCache = new FastLRU<string, { data: Role[]; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});

const inflightUserCounts = new Map<string, Promise<number>>();
const inflightRoles = new Map<string, Promise<Role[]>>();

function getCacheKey(tenantId?: DatabaseId | null | string): string {
  const workerIndex = testWorkerContext.getStore();
  const base = tenantId ? String(tenantId) : "global";
  return workerIndex ? `${workerIndex}:${base}` : base;
}

export async function getCachedUserCount(
  tenantId?: DatabaseId | null,
  multiTenant?: boolean,
): Promise<number> {
  const now = Date.now();
  const key = getCacheKey(tenantId);

  const cached = userCountCache.get(key);
  if (!IS_BUN_TEST && cached && now - cached.timestamp < USER_COUNT_CACHE_TTL_MS) {
    return cached.count;
  }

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

export async function getCachedRoles(tenantId?: DatabaseId | null): Promise<Role[]> {
  const now = Date.now();
  const key = getCacheKey(tenantId);
  const cached = rolesCache.get(key);
  if (cached && now - cached.timestamp < USER_PERM_CACHE_TTL_MS) return cached.data;
  if (inflightRoles.has(key)) return inflightRoles.get(key)!;

  const workPromise = (async () => {
    try {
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

export async function invalidateUserCountCache(tenantId?: string | null): Promise<void> {
  const key = getCacheKey(tenantId);
  userCountCache.delete(key);
  cacheService.delete(`userCount:${key}`, tenantId ?? undefined).catch((err) => {
    logger.debug("[authorization-cache] userCount delete failed", err);
  });
}

export async function invalidateRolesCache(tenantId?: string | null): Promise<void> {
  const key = getCacheKey(tenantId);
  const cached = rolesCache.get(key);
  if (cached?.data) {
    invalidateRoleBitsetsGlobally();
  }
  rolesCache.delete(key);
  cacheService.delete(`roles:${key}`, tenantId ?? undefined).catch((err) => {
    logger.debug("[authorization-cache] roles delete failed", err);
  });
}

// ─── Credential Auth Cache (merged from credential-auth-cache.ts) ───────────

export const CREDENTIAL_AUTH_CACHE_TTL_S = 60;

export interface CredentialAuthCacheEntry {
  user: Record<string, unknown>;
  tenantId: string;
  expiresAt?: string | null;
  revoked?: boolean;
}

export function websiteTokenCacheKey(tokenHash: string): string {
  return `apitoken:${tokenHash}`;
}

export function apiKeyCacheKey(keyHash: string): string {
  return `apikey:${keyHash}`;
}

export function websiteTokenAuthTags(tokenId: string): string[] {
  return ["auth", "auth:credential", "website-token", `website-token:${tokenId}`];
}

export function apiKeyAuthTags(apiKeyId: string): string[] {
  return ["auth", "auth:credential", "api-key", `api-key:${apiKeyId}`];
}

export function getWebsiteTokenAuthCacheSync(
  tokenHash: string,
  tenantId?: DatabaseId | string | null,
): CredentialAuthCacheEntry | null {
  return cacheService.getSync<CredentialAuthCacheEntry>(
    websiteTokenCacheKey(tokenHash),
    tenantId as DatabaseId,
  );
}

export function getApiKeyAuthCacheSync(
  keyHash: string,
  tenantId?: DatabaseId | string | null,
): CredentialAuthCacheEntry | null {
  return cacheService.getSync<CredentialAuthCacheEntry>(
    apiKeyCacheKey(keyHash),
    tenantId as DatabaseId,
  );
}

export function isWebsiteTokenAuthNegativeHit(
  tokenHash: string,
  tenantId?: DatabaseId | string | null,
): boolean {
  return cacheService.isNegativeHit(websiteTokenCacheKey(tokenHash), tenantId as DatabaseId);
}

export function isApiKeyAuthNegativeHit(
  keyHash: string,
  tenantId?: DatabaseId | string | null,
): boolean {
  return cacheService.isNegativeHit(apiKeyCacheKey(keyHash), tenantId as DatabaseId);
}

export async function setWebsiteTokenAuthCache(
  tokenHash: string,
  entry: CredentialAuthCacheEntry,
  tokenId: string,
  tenantId?: DatabaseId | string | null,
): Promise<void> {
  await cacheService.set(
    websiteTokenCacheKey(tokenHash),
    entry,
    CREDENTIAL_AUTH_CACHE_TTL_S,
    tenantId as DatabaseId,
    CacheCategory.SESSION,
    websiteTokenAuthTags(tokenId),
  );
}

export async function setApiKeyAuthCache(
  keyHash: string,
  entry: CredentialAuthCacheEntry,
  apiKeyId: string,
  tenantId?: DatabaseId | string | null,
): Promise<void> {
  await cacheService.set(
    apiKeyCacheKey(keyHash),
    entry,
    CREDENTIAL_AUTH_CACHE_TTL_S,
    tenantId as DatabaseId,
    CacheCategory.SESSION,
    apiKeyAuthTags(apiKeyId),
  );
}

export function recordWebsiteTokenAuthMiss(
  tokenHash: string,
  tenantId?: DatabaseId | string | null,
): void {
  cacheService.recordMiss(websiteTokenCacheKey(tokenHash), tenantId as DatabaseId);
}

export function recordApiKeyAuthMiss(keyHash: string, tenantId?: DatabaseId | string | null): void {
  cacheService.recordMiss(apiKeyCacheKey(keyHash), tenantId as DatabaseId);
}

export async function invalidateWebsiteTokenAuth(
  tokenId: string,
  tenantId?: DatabaseId | string | null,
  storedTokenHash?: string | null,
): Promise<void> {
  const tid = tenantId ?? "*";
  await cacheService.clearByTags([`website-token:${tokenId}`], tid);
  if (storedTokenHash) {
    await cacheService.delete(websiteTokenCacheKey(storedTokenHash), tenantId);
  }
}

export async function invalidateApiKeyAuth(
  apiKeyId: string,
  tenantId?: DatabaseId | string | null,
  storedKeyHash?: string | null,
): Promise<void> {
  const tid = tenantId ?? "*";
  await cacheService.clearByTags([`api-key:${apiKeyId}`], tid);
  if (storedKeyHash) {
    await cacheService.delete(apiKeyCacheKey(storedKeyHash), tenantId);
  }
}
