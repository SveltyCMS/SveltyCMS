/**
 * @file src/databases/tenant-adapter.ts
 * @description
 * Request-scoped tenant binding: wraps a DatabaseAdapter so every domain
 * method receives tenantId in its last options bag (deep: media.files, system.jobs, …).
 *
 * ### Features:
 * - Deep auto-inject of tenantId (crud, auth, content, media, collection, system)
 * - unscoped() escape hatch for system/scheduler/cross-tenant ops
 * - Optional AsyncLocalStorage for getRequestDbAdapter()
 *
 * ### Usage:
 * ```typescript
 * // hooks after tenant resolution:
 * locals.dbAdapter = forTenant(rawAdapter, locals.tenantId);
 * locals.dbAdapterUnscoped = rawAdapter;
 *
 * // call sites never pass tenantId:
 * await locals.dbAdapter.crud.findMany("posts", {});
 * await locals.dbAdapter.media.files.upload(file);
 *
 * // system jobs:
 * await locals.dbAdapterUnscoped.system.jobs.getNextReady(10, withSystemScope("scheduler"));
 * ```
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseAdapter, DatabaseId, BaseQueryOptions } from "./db-interface";
import { createTenantInjectingProxy } from "./core/proxy-utils";
import { hasTenantBypass } from "./system-tenant-scope";

export type TenantBoundAdapter = DatabaseAdapter & {
  /** Raw adapter without tenant injection (migrations, scheduler, multi-tenant admin). */
  unscoped(): DatabaseAdapter;
  /** Bound tenant id for this request. */
  readonly boundTenantId: DatabaseId;
};

/** Request-scoped store for the active tenant-bound adapter. */
const tenantAls = new AsyncLocalStorage<TenantBoundAdapter>();

/**
 * Run `fn` with `adapter` as the request DB (see {@link getRequestDbAdapter}).
 */
export function runWithTenantAdapter<T>(adapter: TenantBoundAdapter, fn: () => T): T {
  return tenantAls.run(adapter, fn);
}

/**
 * Returns the adapter bound for the current async context, if any.
 * Prefer `event.locals.dbAdapter` in hooks/routes; use this for deep call stacks.
 */
export function getRequestDbAdapter(): TenantBoundAdapter | null {
  return tenantAls.getStore() ?? null;
}

/** Bound-adapter cache: one bound adapter per (raw adapter, tenant) for per-request reuse. */
const forTenantCache = new WeakMap<DatabaseAdapter, Map<DatabaseId, TenantBoundAdapter>>();
/** Small cap: evict the oldest tenant binding so a tenant-cardinality spike cannot pin adapters. */
const FOR_TENANT_CACHE_CAP = 100;

function buildTenantBoundAdapter(
  adapter: DatabaseAdapter,
  defaultTenantId: DatabaseId,
): TenantBoundAdapter {
  const injectTenant = (options?: BaseQueryOptions): BaseQueryOptions => {
    // Never override explicit tenantId (including the documented global
    // `null` scope) or intentional system/legacy bypass.
    if (options && hasTenantBypass(options)) {
      return options;
    }
    if (options && options.tenantId !== undefined) {
      return options;
    }
    return {
      ...options,
      tenantId: options?.tenantId ?? defaultTenantId,
    };
  };

  const tenantAdapter: TenantBoundAdapter = {
    ...adapter,
    boundTenantId: defaultTenantId,
    crud: createTenantInjectingProxy(adapter.crud, injectTenant) as DatabaseAdapter["crud"],
    auth: createTenantInjectingProxy(adapter.auth, injectTenant) as DatabaseAdapter["auth"],
    content: createTenantInjectingProxy(
      adapter.content,
      injectTenant,
    ) as DatabaseAdapter["content"],
    media: createTenantInjectingProxy(adapter.media, injectTenant) as DatabaseAdapter["media"],
    collection: createTenantInjectingProxy(
      adapter.collection,
      injectTenant,
    ) as DatabaseAdapter["collection"],
    system: createTenantInjectingProxy(adapter.system, injectTenant) as DatabaseAdapter["system"],
    batch: (adapter.batch
      ? createTenantInjectingProxy(adapter.batch, injectTenant)
      : adapter.batch) as DatabaseAdapter["batch"],
    fts: (adapter.fts
      ? createTenantInjectingProxy(adapter.fts, injectTenant)
      : adapter.fts) as DatabaseAdapter["fts"],

    unscoped(): DatabaseAdapter {
      return adapter;
    },
  };

  // Preserve non-function props (type, isConnected, capabilities, …)
  return new Proxy(tenantAdapter, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      const raw: unknown = Reflect.get(adapter, prop, adapter);
      if (typeof raw === "function") return raw.bind(adapter);
      return raw;
    },
  });
}

/**
 * Wrap adapter to auto-inject `defaultTenantId` into every options bag.
 * Does not invent a tenant when multi-tenant is off — caller should only wrap when resolved.
 */
export function forTenant(
  adapter: DatabaseAdapter,
  defaultTenantId: DatabaseId,
): TenantBoundAdapter {
  let tenantCache = forTenantCache.get(adapter);
  if (!tenantCache) {
    tenantCache = new Map();
    forTenantCache.set(adapter, tenantCache);
  }

  const cachedBound = tenantCache.get(defaultTenantId);
  if (cachedBound) return cachedBound;

  const bound = buildTenantBoundAdapter(adapter, defaultTenantId);

  if (tenantCache.size >= FOR_TENANT_CACHE_CAP) {
    const oldestKey = tenantCache.keys().next().value;
    if (oldestKey !== undefined) tenantCache.delete(oldestKey);
  }
  tenantCache.set(defaultTenantId, bound);
  return bound;
}

/**
 * Bind request adapter after tenant resolution.
 * - multiTenant + tenantId → forTenant wrap
 * - otherwise → raw adapter (single-tenant / pre-auth)
 */
export function bindRequestDbAdapter(
  raw: DatabaseAdapter | null | undefined,
  tenantId: DatabaseId | null | undefined,
  multiTenant: boolean,
): {
  dbAdapter: DatabaseAdapter | null;
  dbAdapterUnscoped: DatabaseAdapter | null;
} {
  if (!raw) return { dbAdapter: null, dbAdapterUnscoped: null };
  if (multiTenant && tenantId) {
    const bound = forTenant(raw, tenantId);
    return { dbAdapter: bound, dbAdapterUnscoped: raw };
  }
  return { dbAdapter: raw, dbAdapterUnscoped: raw };
}

/**
 * Sync PG pool routing (`_currentTenantId`) and optional session GUC.
 * Safe no-op on adapters that do not implement setTenantContext.
 * Returns void on the warm no-op so callers can skip `await` (no microtask).
 */
export function applyAdapterTenantContext(
  adapter: DatabaseAdapter | null | undefined,
  tenantId: DatabaseId | null | undefined,
): void | Promise<void> {
  if (!adapter) return;
  const raw =
    typeof (adapter as TenantBoundAdapter).unscoped === "function"
      ? (adapter as TenantBoundAdapter).unscoped()
      : adapter;
  const targetTenant = (tenantId ?? null) as string | null;
  const current =
    (raw as { currentTenantId?: string | null }).currentTenantId ??
    (raw as { _currentTenantId?: string | null })._currentTenantId;
  if (current === targetTenant) {
    return;
  }
  const fn = (raw as { setTenantContext?: (id: string | null) => Promise<void> }).setTenantContext;
  if (typeof fn === "function") {
    return fn.call(raw, targetTenant);
  }
}
