/**
 * @file src/databases/auth/permission-epoch.server.ts
 * @description Publishes the permission epoch across workers and reads it back
 * cheaply enough for the session hot path.
 *
 * The in-process epoch (`permission-bitmask.ts`) only knows about role writes
 * THIS worker saw. A role or permission change written by another worker — or by
 * a CLI/seed process — must still reach live sessions, otherwise a revoked grant
 * survives until the session expires.
 *
 * Features:
 * - `publishPermissionEpoch()` bumps the local epoch, invalidates the in-process
 *   role bitsets and writes the value to the shared cache
 * - `getPermissionEpoch()` returns `max(local, distributed)` and memoizes the
 *   distributed read for one window, so the session path pays at most one cache
 *   round-trip per process per window — never one per request
 * - Fail-open to the local epoch (a cache outage must not freeze authorization);
 *   it never resolves to "0 grants"
 */

import { cacheService } from "@src/databases/cache/cache-service";
import { logger } from "@utils/logger";
import {
  getRoleBitsetVersion,
  invalidateRoleBitsetsGlobally,
  primePermissionEpoch,
} from "./permission-bitmask";

/**
 * System-wide epoch, stored in the default (no-tenant) namespace: a role change
 * in any tenant advances the same number, so every worker's sessions re-resolve
 * their mask once. Per-tenant granularity would need one key per tenant and a
 * read per session tenant on the hot path — not worth it for a value that
 * changes on admin actions only.
 */
export const PERMISSION_EPOCH_CACHE_KEY = "auth:perm:epoch";
/** Longest possible session lifetime (30 days) — the marker must outlive every session. */
export const PERMISSION_EPOCH_TTL_SECONDS = 30 * 24 * 60 * 60;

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
