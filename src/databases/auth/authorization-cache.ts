/**
 * @file src/databases/auth/authorization-cache.ts
 * @description Tenant-scoped LRU + distributed cache coordination for user counts and role catalogs.
 *
 * Extracted from `src/hooks/handle-authorization.ts` so SDK namespaces, login
 * routes, setup flows, and config services can invalidate or read authorization
 * caches without importing SvelteKit hook middleware.
 *
 * Features:
 * - Bounded FastLRU per-tenant user-count and role-catalog caches
 * - In-flight promise deduplication for cache stampede protection
 * - Distributed cacheService write-through and invalidation
 * - Global role-bitset epoch invalidation when roles change
 */

import type { Role } from "@src/databases/auth/types";
import type { DatabaseId } from "@src/content/types";
import {
  cacheService,
  USER_COUNT_CACHE_TTL_MS,
  USER_COUNT_CACHE_TTL_S,
  USER_PERM_CACHE_TTL_MS,
  USER_PERM_CACHE_TTL_S,
} from "@src/databases/cache/cache-service";
import { auth, dbAdapter } from "@src/databases/db";
import { getErrorMessage } from "@utils/error-handling";
import { logger } from "@utils/logger";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { testWorkerContext } from "@utils/test-worker-context";
import { seedRoleTiers } from "@utils/rate-limit/role-tiers";
import { invalidateRoleBitsetsGlobally } from "@src/databases/auth/permission-bitmask";
import { FastLRU } from "@utils/native-utils";

const IS_BUN_TEST = Boolean(process?.env?.BUN_TEST);

// Bounded capacity — per-tenant keys must never grow without bound in
// multi-tenant deployments (FastLRU evicts least-recently-used at capacity).
const MAX_CACHE_ENTRIES = 5000;

const userCountCache = new FastLRU<string, { count: number; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});
const rolesCache = new FastLRU<string, { data: Role[]; timestamp: number }>({
  max: MAX_CACHE_ENTRIES,
});

// Cache stampede mitigation: in-flight promise deduplication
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
      // 🛡️ PROXY SHAPE GUARD: `auth` is a Proxy over __AUTH_INSTANCE__ — the
      // proxy object is ALWAYS truthy, even when the global instance is unset
      // (a page request racing the boot, or the auth service initializer
      // failing). `if (!auth)` can therefore never fire; a truthy proxy with a
      // missing method previously threw "getAllRoles is not a function" on the
      // roles path. Guard the method shape, mirroring getUserCount.
      //
      // Some boot paths (observed on the MariaDB harness, where the API work
      // runs off the main thread) never set `__AUTH_INSTANCE__` at all. The
      // adapter module is the same role source and IS present wherever queries
      // work, so fall back to it instead of fail-closing every non-admin request.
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
    // One global epoch bump invalidates every cached grants view: the per-role bitset
    // cache this loop used to clear was removed with the legacy Uint32Array slice.
    invalidateRoleBitsetsGlobally();
  }
  rolesCache.delete(key);
  cacheService.delete(`roles:${key}`, tenantId ?? undefined).catch((err) => {
    logger.debug("[authorization-cache] roles delete failed", err);
  });
}
