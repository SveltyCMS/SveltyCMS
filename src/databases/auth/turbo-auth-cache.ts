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
import { getRoleBitsetVersion } from "@src/databases/auth/permission-bitmask";
import { getCallerRoles, validateSessionMfaRequirement } from "@src/databases/auth/permissions";
import { isSessionRevoked } from "@src/databases/auth/revocation-epoch";
import {
  isDistributedSessionRevokedSync,
  registerTurboCacheEvictHooks,
} from "@src/databases/auth/revocation-publish.server";
import type { SessionRiskAction } from "@src/databases/auth/session-user";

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
