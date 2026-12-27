/**
 * @file src/services/core/settings-service.ts
 * @description Server-only settings cache and management
 *
 * Features:
 * - server-side cache
 * - type-safe getters
 * - database synchronization
 * - settings import/export
 */

import { privateConfigSchema } from "../../databases/private-config-schema";
import { publicConfigSchema } from "../../databases/public-config-schema";
import { getConfigStamp } from "@src/databases/config-state";
import { lazyModule } from "@utils/lazy-module";
import { logger } from "@utils/logger";
import type { IDBAdapter } from "@src/databases/db-interface";
import type { InferOutput } from "valibot";

/** Cached lazy handle to the cache service — one module-registry lookup instead of one per call. */
const loadCacheServiceModule = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);

/** Cached lazy handle to the DB module — one module-registry lookup instead of one per call. */
const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));

export type PrivateEnv = InferOutput<typeof privateConfigSchema>;
export type PublicEnv = InferOutput<typeof publicConfigSchema> & {
  PKG_VERSION?: string;
};

import {
  INFRASTRUCTURE_KEYS,
  KNOWN_PUBLIC_KEYS,
  KNOWN_PRIVATE_KEYS,
} from "@src/databases/db-utils";

// Internal server-side cache per tenant
interface SettingsCache {
  loaded: boolean;
  loadedAt: number;
  private: PrivateEnv;
  public: PublicEnv;
  /** Config generation this cache was built from — stale when it mismatches getConfigStamp(). */
  configStamp?: number;
}

const GLOBAL_TENANT = "global";
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes TTL

/**
 * Settings Management Service
 */
export class SettingsService {
  private caches = new Map<string, SettingsCache>();
  private pkgVersionPromise: Promise<string> | null = null;
  /** One-shot log latch for the pre-boot "preferences not ready" retry path. */
  private warnedPreferencesNotReady = false;

  constructor() {}

  private getOrCreateCache(tenantId: string = GLOBAL_TENANT): SettingsCache {
    if (!this.caches.has(tenantId)) {
      this.caches.set(tenantId, {
        loaded: false,
        loadedAt: 0,
        private: {} as PrivateEnv,
        public: { PKG_VERSION: "0.0.0" } as PublicEnv,
      });
    }
    return this.caches.get(tenantId)!;
  }

  private async loadPkgVersion(): Promise<string> {
    if (!this.pkgVersionPromise) {
      this.pkgVersionPromise = import("@root/package.json")
        .then((pkg) => pkg.version || "0.0.0")
        .catch(() => "0.0.0");
    }
    return this.pkgVersionPromise;
  }

  /**
   * Loads settings from the database into the server-side cache.
   */
  public async loadSettingsCache(
    tenantId: string = GLOBAL_TENANT,
    overrides?: { dbAdapter: IDBAdapter; getPrivateEnv: () => PrivateEnv },
  ): Promise<SettingsCache> {
    const cacheKey = `settings:cache:${tenantId}`;
    // Config reloads (setup completion, reinitializeSystem, HMR) replace the
    // in-memory private config. Any cached settings built from an older config
    // generation are stale — including Redis/LRU entries — so compare stamps
    // BEFORE trusting cached copies, otherwise a pre-setup cache with a
    // file-fallback config (no env overrides) can shadow the real config for
    // the full TTL (5 min).
    const currentConfigStamp = getConfigStamp();
    // Authoritative in-memory snapshot first: it is this process's source of
    // truth, so a fresh entry beats any distributed copy and skips a cache
    // round-trip on the hottest settings path. The config stamp still fences
    // entries built from a previous config generation.
    if (!overrides) {
      const inMemory = this.caches.get(tenantId);
      if (
        inMemory &&
        inMemory.loaded &&
        inMemory.configStamp === currentConfigStamp &&
        Date.now() - inMemory.loadedAt < CACHE_TTL
      ) {
        return inMemory;
      }
    }
    if (!overrides && typeof window === "undefined" && import.meta.env.SSR) {
      try {
        const { cacheService } = await loadCacheServiceModule();
        const cached = cacheService.getSync<SettingsCache>(cacheKey, tenantId);
        if (
          cached &&
          cached.loaded &&
          cached.configStamp === currentConfigStamp &&
          Date.now() - cached.loadedAt < CACHE_TTL
        ) {
          this.caches.set(tenantId, cached);
          return cached;
        }
        const asyncCached = await cacheService.get<SettingsCache>(cacheKey, tenantId);
        if (
          asyncCached &&
          asyncCached.loaded &&
          asyncCached.configStamp === currentConfigStamp &&
          Date.now() - asyncCached.loadedAt < CACHE_TTL
        ) {
          this.caches.set(tenantId, asyncCached);
          return asyncCached;
        }
      } catch {
        // Ignored
      }
    }

    const cache = this.getOrCreateCache(tenantId);
    const now = Date.now();

    if (
      cache.loaded &&
      (now - cache.loadedAt > CACHE_TTL || cache.configStamp !== currentConfigStamp)
    ) {
      cache.loaded = false;
      logger.debug(
        `Settings cache invalidated for tenant ${tenantId} (TTL expired or config reloaded)`,
      );
    }

    if (cache.loaded && !overrides) {
      return cache;
    }

    try {
      let dbAdapter: any;
      let getPrivateEnv: any = () => ({}) as any;

      if (typeof window === "undefined" && import.meta.env.SSR) {
        const dbModule = overrides || (await loadDbModule());
        dbAdapter = dbModule.dbAdapter;
        getPrivateEnv = dbModule.getPrivateEnv;

        // 🚀 WAIT for the database to be fully booted before touching preferences.
        // During early startup, the adapter exists but the "system" plugin hasn't
        // mounted preferences yet, causing "getMany is not a function".
        if (!overrides) {
          try {
            const { ensureFullInitialization } = await loadDbModule();
            await ensureFullInitialization();
          } catch {
            // Boot hasn't started yet — use empty cache
          }
        }
      } else {
        dbAdapter = overrides?.dbAdapter;
        getPrivateEnv = overrides?.getPrivateEnv || (() => ({}) as any);
      }

      // Refresh adapter reference after ensuring initialization
      const freshAdapter = overrides
        ? dbAdapter
        : typeof window === "undefined" && import.meta.env.SSR
          ? (await loadDbModule()).dbAdapter
          : null;

      if (
        !freshAdapter?.system?.preferences ||
        typeof (freshAdapter.system as any).preferences?.getMany !== "function"
      ) {
        // NOT loaded yet: do NOT stamp `loaded = true` here. A request that
        // arrives while the adapter is still booting (preferences not mounted)
        // used to cache an empty public snapshot for the full 5-minute TTL —
        // which wiped AVAILABLE_CONTENT_LANGUAGES, SITE_STARTER_ENABLED and
        // PREVIEW_SECRET for every request in that window, and also made the
        // boot-time warm below (`loadSettingsCache()`) short-circuit on the
        // poisoned entry. Returning the transient snapshot lets the next call
        // retry once the boot completes.
        if (!this.warnedPreferencesNotReady) {
          this.warnedPreferencesNotReady = true;
          logger.warn(
            `Database adapter "system.preferences" module not ready, using transient empty settings cache for tenant ${tenantId}`,
          );
        }
        cache.public.PKG_VERSION = await this.loadPkgVersion();
        return cache;
      }

      const [publicResult, privateResult] = await Promise.all([
        freshAdapter.system.preferences.getMany(KNOWN_PUBLIC_KEYS, {
          scope: "system",
          tenantId: tenantId as any,
        }),
        freshAdapter.system.preferences.getMany(KNOWN_PRIVATE_KEYS, {
          scope: "system",
          tenantId: tenantId as any,
        }),
      ]);

      if (!publicResult.success) {
        throw new Error(
          `Failed to load public settings for tenant ${tenantId}: ${publicResult.error?.message || "Unknown error"}`,
        );
      }

      const publicSettings = publicResult.data || {};
      const privateDynamic = privateResult.success ? privateResult.data || {} : {};
      const inMemoryConfig = getPrivateEnv();

      let privateConfig: PrivateEnv;
      if (inMemoryConfig) {
        privateConfig = inMemoryConfig as any;
      } else {
        try {
          // 🚀 HARDENING: privateEnv not loaded yet — reload it (env-merged)
          // before falling back to the raw config file, which lacks env
          // overrides (PREVIEW_SECRET, TEST_API_SECRET, ...) and would poison
          // the merged cache for the whole TTL.
          const { loadPrivateConfig } = await import("@src/databases/config-state");
          await loadPrivateConfig();
          const reloaded = getPrivateEnv();
          if (reloaded) {
            privateConfig = reloaded as any;
          } else {
            const isTest = process.env.NODE_ENV === "test" || process.env.TEST_MODE === "true";
            const configPath = "../../config/" + (isTest ? "private.test" : "private");
            const module = await import(/* @vite-ignore */ configPath).catch(() => ({}));
            privateConfig = (module.privateEnv || module) as PrivateEnv;
          }
        } catch (error: any) {
          logger.trace("Private config not found during setup", {
            tenantId,
            error: error.message,
          });
          privateConfig = {} as PrivateEnv;
        }
      }

      for (const key of INFRASTRUCTURE_KEYS) {
        if (key in privateDynamic) {
          delete (privateDynamic as Record<string, unknown>)[key];
        }
      }

      let globalPublic = {};
      let globalPrivate = {};
      if (tenantId !== GLOBAL_TENANT) {
        const globalCache = await this.loadSettingsCache(GLOBAL_TENANT, overrides);
        globalPublic = globalCache.public;
        globalPrivate = globalCache.private;
      }

      const mergedPublic = { ...globalPublic, ...publicSettings };
      const mergedPrivate = Object.assign({}, globalPrivate, privateConfig, privateDynamic);

      cache.private = mergedPrivate as PrivateEnv;
      cache.public = mergedPublic as PublicEnv;
      cache.configStamp = currentConfigStamp;
      cache.public.PKG_VERSION = await this.loadPkgVersion();
      cache.loaded = true;
      cache.loadedAt = Date.now();

      if (!overrides && typeof window === "undefined" && import.meta.env.SSR) {
        try {
          const { cacheService } = await loadCacheServiceModule();
          await cacheService.set(cacheKey, cache, 300, tenantId);
        } catch {
          // Ignored
        }
      }

      const replicas = (mergedPrivate as any).DB_REPLICA_URLS;
      if (replicas && dbAdapter.configureReplicas) {
        dbAdapter.configureReplicas(replicas);
      }

      return cache;
    } catch (error) {
      logger.error(`Failed to load settings cache for tenant ${tenantId}:`, error);
      cache.public.PKG_VERSION = await this.loadPkgVersion();
      throw error;
    }
  }

  public invalidateCache(tenantId?: string): void {
    // Mark snapshots stale instead of deleting them. `getPublicSettingSync` is a
    // synchronous accessor: a deleted entry makes it return an empty cache (every
    // key `undefined`) until some caller happens to await a reload, which flipped
    // settings such as SITE_STARTER_ENABLED to their fail-closed fallback right
    // after the seed wrote `true`. Sync readers now keep the last-known value;
    // the next `loadSettingsCache` refreshes it from the DB because `loaded` is
    // false.
    if (tenantId) {
      const cached = this.caches.get(tenantId);
      if (cached) cached.loaded = false;
      logger.debug(`Settings cache manually invalidated for tenant ${tenantId}`);
      if (typeof window === "undefined" && import.meta.env.SSR) {
        loadCacheServiceModule().then(({ cacheService }) => {
          cacheService.delete(`settings:cache:${tenantId}`, tenantId).catch(() => {
            logger.debug("Settings cache delete failed during invalidation");
          });
        });
      }
    } else {
      for (const cached of this.caches.values()) cached.loaded = false;
      logger.debug("All settings caches manually invalidated");
      if (typeof window === "undefined" && import.meta.env.SSR) {
        loadCacheServiceModule().then(({ cacheService }) => {
          cacheService.clearByPattern("settings:cache:*").catch(() => {
            logger.debug("Settings cache clearByPattern failed during invalidation");
          });
        });
      }
    }
  }

  /**
   * Drop the in-memory snapshots entirely.
   *
   * Hard reset for DB wipes (testing reset): unlike `invalidateCache`, sync
   * readers observe no values afterwards, so stale settings cannot survive the
   * wipe that removed the rows they came from.
   */
  public clearCache(tenantId?: string): void {
    if (tenantId) {
      this.caches.delete(tenantId);
      logger.debug(`Settings cache cleared for tenant ${tenantId}`);
      return;
    }
    this.caches.clear();
    logger.debug("All settings caches cleared");
  }

  public async getPrivateSetting<K extends keyof PrivateEnv>(
    key: K,
    tenantId?: string,
  ): Promise<PrivateEnv[K]> {
    const { private: privateEnv } = await this.loadSettingsCache(tenantId);
    return privateEnv[key];
  }

  public async getPublicSetting<K extends keyof PublicEnv>(
    key: K,
    tenantId?: string,
  ): Promise<PublicEnv[K]> {
    const { public: publicEnv } = await this.loadSettingsCache(tenantId);
    return publicEnv[key];
  }

  public async getUntypedSetting<T = unknown>(
    key: string,
    scope?: "public" | "private",
    tenantId?: string,
  ): Promise<T | undefined> {
    const effectiveTenantId = tenantId || GLOBAL_TENANT;
    const { public: publicEnv, private: privateEnv } =
      await this.loadSettingsCache(effectiveTenantId);

    if (
      (!scope || scope === "public") &&
      (publicEnv as Record<string, unknown>)[key] !== undefined
    ) {
      return (publicEnv as unknown as Record<string, T>)[key];
    }
    if (
      (!scope || scope === "private") &&
      (privateEnv as Record<string, unknown>)[key] !== undefined
    ) {
      return (privateEnv as unknown as Record<string, T>)[key];
    }
    return undefined;
  }

  public getPublicSettingSync<K extends keyof PublicEnv>(
    key: K,
    tenantId: string = GLOBAL_TENANT,
  ): PublicEnv[K] {
    return this.getOrCreateCache(tenantId || GLOBAL_TENANT).public[key];
  }

  public getPrivateSettingSync<K extends keyof PrivateEnv>(
    key: K,
    tenantId: string = GLOBAL_TENANT,
  ): PrivateEnv[K] {
    return this.getOrCreateCache(tenantId || GLOBAL_TENANT).private[key];
  }

  public async setPrivateSetting<K extends keyof PrivateEnv>(
    key: K,
    value: PrivateEnv[K],
    tenantId: string = GLOBAL_TENANT,
  ): Promise<void> {
    if (typeof window !== "undefined" || !import.meta.env.SSR) {
      throw new Error("setPrivateSetting is server-only");
    }
    const { dbAdapter } = await loadDbModule();
    if (!dbAdapter?.system.preferences) {
      throw new Error("Database adapter not available");
    }

    const effectiveTenantId = tenantId || GLOBAL_TENANT;
    const res = await dbAdapter.system.preferences.set(key as string, value, {
      scope: "system",
      tenantId: effectiveTenantId as any,
    });

    if (!res.success) {
      throw new Error(res.error?.message || `Failed to update private setting: ${key as string}`);
    }

    // Write through: a handler may render a page that reads this key
    // synchronously before any async reload runs (the seed writes
    // SITE_STARTER_ENABLED and the next request gates the public site on it).
    this.getOrCreateCache(effectiveTenantId).private[key] = value;
    // Non-global tenants inherit from GLOBAL_TENANT, so only a global write
    // needs to invalidate every tenant's cached snapshot.
    if (effectiveTenantId === GLOBAL_TENANT) {
      this.invalidateCache();
    } else {
      this.invalidateCache(effectiveTenantId);
    }
  }

  public async setPublicSetting<K extends keyof PublicEnv>(
    key: K,
    value: PublicEnv[K],
    tenantId: string = GLOBAL_TENANT,
  ): Promise<void> {
    if (typeof window !== "undefined" || !import.meta.env.SSR) {
      throw new Error("setPublicSetting is server-only");
    }
    const { dbAdapter } = await loadDbModule();
    if (!dbAdapter?.system.preferences) {
      throw new Error("Database adapter not available");
    }

    const effectiveTenantId = tenantId || GLOBAL_TENANT;
    const res = await dbAdapter.system.preferences.set(key as string, value, {
      scope: "system",
      tenantId: effectiveTenantId as any,
    });

    if (!res.success) {
      throw new Error(res.error?.message || `Failed to update public setting: ${key as string}`);
    }

    // Write through — see `setPrivateSetting` for the sync-reader rationale.
    this.getOrCreateCache(effectiveTenantId).public[key] = value;
    // Non-global tenants inherit from GLOBAL_TENANT, so only a global write
    // needs to invalidate every tenant's cached snapshot.
    if (effectiveTenantId === GLOBAL_TENANT) {
      this.invalidateCache();
    } else {
      this.invalidateCache(effectiveTenantId);
    }
  }

  public async getAllSettings(tenantId?: string): Promise<Record<string, unknown>> {
    const { public: publicEnv, private: privateEnv } = await this.loadSettingsCache(tenantId);
    return {
      public: { ...publicEnv },
      private: { ...privateEnv },
    } as Record<string, unknown>;
  }

  public async updateSettingsFromSnapshot(
    snapshot: Record<string, unknown>,
    tenantId: string = GLOBAL_TENANT,
  ): Promise<{ updated: number }> {
    if (typeof window !== "undefined" || !import.meta.env.SSR) {
      throw new Error("updateSettingsFromSnapshot is server-only");
    }
    const { dbAdapter } = await loadDbModule();
    if (!dbAdapter?.system.preferences) {
      throw new Error("Database adapter not available");
    }

    const snap = snapshot as any;
    const settings = snap.settings ?? snap;
    const ops: any[] = [];

    for (const [key, value] of Object.entries(settings)) {
      const v = (value as any)?.value !== undefined ? (value as any).value : value;
      ops.push({ key, value: v, scope: "system" });
    }

    const res = await dbAdapter.system.preferences.setMany(ops, {
      tenantId: tenantId as any,
    });
    if (!res.success) {
      throw new Error(res.error?.message || "Failed to update settings");
    }

    this.invalidateCache(tenantId);
    return { updated: ops.length };
  }
}

export const settingsService = new SettingsService();

// Export convenience functions for backward compatibility
export const loadSettingsCache = settingsService.loadSettingsCache.bind(settingsService);
export const invalidateSettingsCache = settingsService.invalidateCache.bind(settingsService);
export const clearSettingsCache = settingsService.clearCache.bind(settingsService);
export const getPrivateSetting = settingsService.getPrivateSetting.bind(settingsService);
export const getPublicSetting = settingsService.getPublicSetting.bind(settingsService);
export const getUntypedSetting = settingsService.getUntypedSetting.bind(settingsService);
export const getPublicSettingSync = settingsService.getPublicSettingSync.bind(settingsService);
export const getPrivateSettingSync = settingsService.getPrivateSettingSync.bind(settingsService);
export const getAllSettings = settingsService.getAllSettings.bind(settingsService);
export const setPrivateSetting = settingsService.setPrivateSetting.bind(settingsService);
export const setPublicSetting = settingsService.setPublicSetting.bind(settingsService);
export const updateSettingsFromSnapshot =
  settingsService.updateSettingsFromSnapshot.bind(settingsService);
