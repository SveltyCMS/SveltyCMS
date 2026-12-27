/**
 * @file src/databases/auth/revocation-publish.server.ts
 * @description Publishes a session revocation to every layer that can outlive
 * the write: the in-process revocation epoch and the shared cache.
 *
 * Features:
 * - In-process epoch for sub-microsecond same-worker invalidation (global, tenant, user)
 * - Distributed markers (`auth:revoke:global`, `auth:revoke:tenant:<id>`,
 *   `auth:revoke:user:<id>`) so other workers reject warm session snapshots
 *   issued before the change
 * - Fail-open only for the marker write (the DB/cache purge is authoritative)
 * - Memoized marker reads: one cache round-trip per scope per 5s window, never per request
 *
 * Memo bound: a revocation published on node A is observed by node B within
 * `DISTRIBUTED_REVOKE_MEMO_MS` (5 s) of the publish — a peer may serve a stale
 * "not revoked" answer for at most that window, never longer. The publishing
 * node drops its own memo entry inside publish*(), so same-node revocation is
 * immediate.
 */

import { cacheService } from "@src/databases/cache/cache-service";
import { logger } from "@utils/logger";
import { revokeAllSessions, revokeTenantSessions, revokeUserSessions } from "./revocation-epoch";
import {
  getRoleBitsetVersion,
  invalidateRoleBitsetsGlobally,
  primePermissionEpoch,
} from "./permission-bitmask";

/** Must match the reader in `src/hooks/handle-authentication.ts`. */
export const USER_REVOCATION_CACHE_PREFIX = "auth:revoke:user:";
/** Tenant-wide marker, stored inside the revoked tenant's own cache namespace. */
export const TENANT_REVOCATION_CACHE_PREFIX = "auth:revoke:tenant:";
/**
 * System-wide marker. Stored in the default (no-tenant) namespace so a worker
 * serving ANY tenant reads the same key — a global revocation is not per-tenant.
 */
export const GLOBAL_REVOCATION_CACHE_KEY = "auth:revoke:global";
/** Longest possible session lifetime (30 days) — the marker must outlive every session. */
export const REVOCATION_MARKER_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Revocation granularity published to the shared cache. */
export type RevocationScope = "global" | "tenant" | "user";

const DISTRIBUTED_REVOKE_MEMO_MS = 5_000;
/** Mirrors `MAX_TRACKED_REVOCATIONS` in `revocation-epoch.ts`. */
const MAX_DISTRIBUTED_MEMO_ENTRIES = 20_000;

interface DistributedRevocationMemoEntry {
  checkedAt: number;
  epoch: number;
}

/**
 * Distributed reads are memoized per (namespace, key): the session hot path must
 * not pay a cache round-trip per request, only one per scope per window.
 */
const distributedRevocationMemo = new Map<string, DistributedRevocationMemoEntry>();

/** Memo key for a scope's advertised marker — mirrors resolveMarker(). */
function memoKeyFor(scope: RevocationScope, id?: string | null, tenantId?: string | null): string {
  const marker = resolveMarker(scope, id, tenantId);
  if (!marker) return `${scope}:${id ?? ""}`;
  return `${marker.tenantId ?? "default"}|${marker.key}`;
}

/**
 * Drops the memo entry for the scope the publishing node just marked, so this
 * node honours its own revocation immediately instead of serving a memoised ok
 * for up to `DISTRIBUTED_REVOKE_MEMO_MS`.
 */
function invalidateMemo(
  scope: RevocationScope,
  id?: string | null,
  tenantId?: string | null,
): void {
  distributedRevocationMemo.delete(memoKeyFor(scope, id, tenantId));
}

type TurboCacheEvictHooks = {
  clear: () => void;
  evictUser: (userId: string) => void;
  evictTenant: (tenantId: string) => void;
};

let turboCacheEvictHooks: TurboCacheEvictHooks | null = null;

/** Registered by `handle-turbo-get.ts` at module load to avoid a circular import. */
export function registerTurboCacheEvictHooks(hooks: TurboCacheEvictHooks): void {
  turboCacheEvictHooks = hooks;
}

/**
 * Mark every session issued for `userId` before "now" as revoked.
 * Returns the epoch so callers can log/trace the exact value.
 */
export async function publishUserRevocation(
  userId: string,
  tenantId?: string | null,
): Promise<number> {
  const epoch = revokeUserSessions(userId);
  invalidateMemo("user", userId, tenantId);
  turboCacheEvictHooks?.evictUser(userId);
  try {
    await cacheService.set(
      `${USER_REVOCATION_CACHE_PREFIX}${userId}`,
      epoch,
      REVOCATION_MARKER_TTL_SECONDS,
      tenantId ?? undefined,
    );
  } catch (error) {
    // The session rows themselves are deleted by the caller; the marker only
    // extends the guarantee to workers that never saw that delete.
    logger.debug("[revocation] distributed marker unavailable", error);
  }
  return epoch;
}

/**
 * Mark every session in the system as revoked ("log out everywhere").
 * Returns the epoch so callers can log/trace the exact value.
 */
export async function publishGlobalRevocation(): Promise<number> {
  const epoch = revokeAllSessions();
  invalidateMemo("global");
  turboCacheEvictHooks?.clear();
  try {
    await cacheService.set(
      GLOBAL_REVOCATION_CACHE_KEY,
      epoch,
      REVOCATION_MARKER_TTL_SECONDS,
      // No tenant: the marker belongs to the shared default namespace so every
      // worker can read it, whichever tenant the request is scoped to.
      undefined,
    );
  } catch (error) {
    // Same fail-open contract as the user marker: the caller still deletes the
    // session rows, and local workers already honour the in-process epoch.
    logger.debug("[revocation] global marker unavailable", error);
  }
  return epoch;
}

/**
 * Mark every session belonging to `tenantId` as revoked (tenant lockout / plan
 * termination). Returns the epoch so callers can log/trace the exact value.
 */
export async function publishTenantRevocation(tenantId: string): Promise<number> {
  const epoch = revokeTenantSessions(tenantId);
  invalidateMemo("tenant", tenantId);
  turboCacheEvictHooks?.evictTenant(tenantId);
  if (epoch === 0) return 0;
  try {
    await cacheService.set(
      `${TENANT_REVOCATION_CACHE_PREFIX}${tenantId}`,
      epoch,
      REVOCATION_MARKER_TTL_SECONDS,
      tenantId,
    );
  } catch (error) {
    // Fail-open only for the marker: the in-process epoch and the session purge
    // remain authoritative for this worker.
    logger.debug("[revocation] tenant marker unavailable", error);
  }
  return epoch;
}

/**
 * Resolves the cache key (and namespace) of a scope's distributed marker.
 * Returns `null` when the scope needs an id that was not supplied.
 */
function resolveMarker(
  scope: RevocationScope,
  id?: string | null,
  tenantId?: string | null,
): { key: string; tenantId: string | undefined } | null {
  switch (scope) {
    case "global":
      return { key: GLOBAL_REVOCATION_CACHE_KEY, tenantId: undefined };
    case "tenant":
      return id ? { key: `${TENANT_REVOCATION_CACHE_PREFIX}${id}`, tenantId: id } : null;
    case "user":
      return id
        ? { key: `${USER_REVOCATION_CACHE_PREFIX}${id}`, tenantId: tenantId ?? undefined }
        : null;
  }
}

/**
 * Synchronous check against the memoized distributed revocation markers, triggering
 * an asynchronous refresh when the 5s window expires. Allows synchronous fast lanes
 * (`getTurboAuthContext`) to honour distributed revocations without blocking.
 */
export function isDistributedSessionRevokedSync(
  issuedAtMs?: number,
  userId?: string | null,
  tenantId?: string | null,
): boolean {
  if (!issuedAtMs || typeof issuedAtMs !== "number") return false;
  const now = Date.now();
  const scopes: Array<[RevocationScope, string | null | undefined]> = [
    ["global", undefined],
    ["tenant", tenantId],
    ["user", userId],
  ];
  for (const [scope, id] of scopes) {
    const marker = resolveMarker(scope, id, tenantId);
    if (!marker) continue;
    const memoKey = `${marker.tenantId ?? "default"}|${marker.key}`;
    const memo = distributedRevocationMemo.get(memoKey);
    if (!memo || now - memo.checkedAt >= DISTRIBUTED_REVOKE_MEMO_MS) {
      void getDistributedRevocationEpoch(scope, id, tenantId);
    }
    if (memo && memo.epoch > 0 && issuedAtMs <= memo.epoch) {
      return true;
    }
  }
  return false;
}

/**
 * Reads the distributed revocation epoch for a scope (`0` when no marker exists).
 *
 * Combine with the in-process check:
 * `isSessionRevoked(issuedAtMs, userId, tenantId) || issuedAtMs < await getDistributedRevocationEpoch(...)`.
 *
 * Cost discipline: one cache read per (namespace, key) per `DISTRIBUTED_REVOKE_MEMO_MS`
 * window. A cache failure is fail-open (returns `0`) — the in-process epoch and the
 * DB session rows still apply.
 */
export async function getDistributedRevocationEpoch(
  scope: RevocationScope,
  id?: string | null,
  tenantId?: string | null,
): Promise<number> {
  const marker = resolveMarker(scope, id, tenantId);
  if (!marker) return 0;

  const memoKey = `${marker.tenantId ?? "default"}|${marker.key}`;
  const now = Date.now();
  const memo = distributedRevocationMemo.get(memoKey);
  if (memo && now - memo.checkedAt < DISTRIBUTED_REVOKE_MEMO_MS) {
    return memo.epoch;
  }

  let epoch = 0;
  try {
    const stored = await cacheService.get<number>(marker.key, marker.tenantId);
    const parsed = typeof stored === "number" ? stored : Number(stored);
    epoch = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch (error) {
    // Distributed cache unavailable — the in-process epoch still applies.
    logger.debug("[revocation] distributed marker unreadable", error);
  }

  if (distributedRevocationMemo.size > MAX_DISTRIBUTED_MEMO_ENTRIES) {
    distributedRevocationMemo.clear();
  }
  distributedRevocationMemo.set(memoKey, { checkedAt: now, epoch });
  return epoch;
}

/**
 * The one distributed revocation predicate: user + tenant + global markers are
 * all compared against the session's issued-at time.
 *
 * Every session read path (hook cache, in-memory store, Redis store) must call
 * this instead of re-deriving the scopes. The session-manager copy omitted the
 * user scope, so a logout-everywhere/user revocation published on another
 * worker was ignored by warm sessions that node held.
 *
 * Cost: one memoized cache read per scope per 5s window. A scope that needs an
 * id the session does not carry costs no round-trip; a cache failure is
 * fail-open (the in-process epoch and the session rows remain authoritative).
 */
export async function isDistributedSessionRevoked(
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

// ─── Permission Epoch (merged from permission-epoch.server.ts) ──────────────

const PERMISSION_EPOCH_CACHE_KEY = "auth:perm:epoch";
/** Longest possible session lifetime (30 days) — the marker must outlive every session. */
const PERMISSION_EPOCH_TTL_SECONDS = 30 * 24 * 60 * 60;

/** One shared-cache read per process per window (mirrors the revocation memo). */
const DISTRIBUTED_EPOCH_MEMO_MS = 5_000;

let _memoCheckedAt = 0;
let _memoEpoch = 0;

/**
 * Publishes "role/permission state changed" to every worker.
 *
 * Bumps and invalidates locally first (same-worker requests must see the change
 * immediately), then writes the epoch to the shared cache. A cache failure is
 * logged, never thrown: the caller is a DB write that has already succeeded.
 */
export async function publishPermissionEpoch(): Promise<number> {
  const epoch = invalidateRoleBitsetsGlobally();
  _memoEpoch = epoch;
  _memoCheckedAt = Date.now();
  try {
    await cacheService.set(PERMISSION_EPOCH_CACHE_KEY, epoch, PERMISSION_EPOCH_TTL_SECONDS);
  } catch (error) {
    logger.debug("[permission-epoch] distributed publish unavailable", error);
  }
  return epoch;
}

/**
 * Current permission epoch: the highest value this worker knows, locally or from
 * the shared cache.
 *
 * Fail-open to the local epoch — a cache outage must not force every request to
 * recompute a mask, and it must never resolve to a value that looks newer than
 * reality (which would invalidate every session on every request).
 */
export async function getPermissionEpoch(): Promise<number> {
  const now = Date.now();
  const memoFresh = _memoCheckedAt > 0 && now - _memoCheckedAt < DISTRIBUTED_EPOCH_MEMO_MS;
  if (!memoFresh) {
    try {
      const stored = await cacheService.get<number>(PERMISSION_EPOCH_CACHE_KEY);
      const parsed = typeof stored === "number" ? stored : Number(stored);
      _memoEpoch = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
    } catch (error) {
      logger.debug("[permission-epoch] distributed epoch unreadable", error);
      _memoEpoch = 0;
    }
    _memoCheckedAt = now;
  }
  if (_memoEpoch > 0) primePermissionEpoch(_memoEpoch);
  return getRoleBitsetVersion();
}

/**
 * Sync view of the last resolved epoch — for callers that already awaited
 * `getPermissionEpoch()` in the same request.
 */
export function getPermissionEpochSync(): number {
  return getRoleBitsetVersion();
}

/** Test seam: forget the memoized distributed read. */
export function resetPermissionEpochMemoForTests(): void {
  _memoCheckedAt = 0;
  _memoEpoch = 0;
}
