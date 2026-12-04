/**
 * @file src/databases/cache/cache-warming-service.ts
 * @description
 * Predictive prefetching and background cache warming service.
 * Monitors system access patterns to proactively load data into hot cache.
 *
 * Features:
 * - Deterministic pattern warming (Collections -> Schemas -> Widgets)
 * - Access-based frequency warming
 * - Staggered non-blocking background loads
 * - Structural reconciliation for cache integrity
 */

import { logger } from "@utils/logger";
import { isRuntimeTeardownError, isTransientPlatformError } from "@utils/transient-error";
import { isSetupComplete } from "../../utils/setup-check-fast";
import { cacheService } from "./cache-service";
import { CacheCategory } from "./types";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import type { DatabaseId } from "@src/databases/db-interface";
import {
  getHotCollections,
  getHotEntries,
  getTrackedTenantIds,
} from "@src/services/intelligence/behavioral-learner";

export class CacheWarmingService {
  private _rewarmTimer: ReturnType<typeof setInterval> | null = null;
  private _telemetryTimer: ReturnType<typeof setTimeout> | null = null;
  private _isWarming = false;
  private _disposed = false;

  /**
   * Stop the periodic re-warm and the deferred telemetry warm. Called on Vite
   * HMR disposal and process exit; without it, a timer can fire after the dev
   * module runner has closed and log a spurious "Failed to warm cache".
   */
  dispose(): void {
    this._disposed = true;
    if (this._rewarmTimer) {
      clearInterval(this._rewarmTimer);
      this._rewarmTimer = null;
    }
    if (this._telemetryTimer) {
      clearTimeout(this._telemetryTimer);
      this._telemetryTimer = null;
    }
  }

  /**
   * Strategically warms critical paths on startup or re-initialization.
   */
  async warmCriticalPaths(db: any): Promise<boolean> {
    if (this._disposed) return false;
    logger.info("🔥 Starting Cache Warming: Critical Paths");
    const start = performance.now();

    try {
      const systemScope = withSystemScope("bootstrap");
      let hasRedirectsCollection = false;
      // 🔴 FIX 1 (cross-tenant + dead work): the previous code wrote
      // `cacheService.set("schema:${schema.name}", ..., /* tenantId */ null, ...)`.
      // (a) That key is NOT read by any consumer — the real schema cache read by
      //     `peekReadySchema()`/`resolveSchema()` is `_schemaCache` in
      //     schema-store.ts, keyed `${tenant||"global"}:${collectionId.toLowerCase()}` and
      //     populated via `prewarmCollectionSchemas()`. These writes were pure dead work.
      // (b) tenantId hardcoded to `null` collapsed every tenant's schema sharing a name
      //     into the single `tenant:default:schema:<name>` slot (e.g. Tenant A's "posts"
      //     overwrote Tenant B's "posts") = cross-tenant cache pollution.
      // Correct behavior: warm the REAL, tenant-scoped schema cache so identical collection
      // names across tenants never collide and the entries are actually read.
      const { prewarmCollectionSchemas } =
        await import("@src/services/sdk/namespaces/collections/schema-store");
      if (db?.collection?.listSchemas && typeof prewarmCollectionSchemas === "function") {
        const schemas = await db.collection.listSchemas(null, systemScope);
        if (schemas.success && Array.isArray(schemas.data)) {
          for (const schema of schemas.data) {
            if (schema.name === "redirects") {
              hasRedirectsCollection = true;
            }
            const schemaTenant = (schema as { tenantId?: string | null }).tenantId ?? null;
            try {
              // Keys by `${schemaTenant||global}:${_id}`, so tenant isolation is preserved.
              prewarmCollectionSchemas([schema], db, schemaTenant);
            } catch {
              // Partial/fieldless schema — non-fatal; resolveSchema covers the miss.
            }
          }
        }
      }

      // 🔴 FIX 2 (dead work): the previous code wrote `cacheService.set("active_theme", ...)` —
      // a key NO read path consumes (ThemeManager/getTheme read `theme:${tenant||"global"}` /
      // adapter `theme:active:<tenant>`). The "active_theme" write was pure dead load that also
      // gave false confidence via the "✨ Cache Warming Complete" log. Write the key that is
      // actually read by theme-manager.ts (`theme:${tenant||"global"}`).
      if (db?.system?.themes?.getActive) {
        const theme = await db.system.themes.getActive(systemScope);
        if (theme.success && theme.data) {
          const themeTenant = (theme.data as { tenantId?: string | null }).tenantId ?? "global";
          await cacheService.set(
            `theme:${themeTenant}`,
            theme.data,
            3600,
            themeTenant,
            CacheCategory.THEME,
            ["theme", `theme:${themeTenant}`],
          );
        }
      }

      // 3. JIT Predictive Redirect Caching (Top 100)
      if (hasRedirectsCollection && db?.crud?.find) {
        try {
          // NOTE: crud.find takes an options bag (3rd arg) — scope must be merged in,
          // not passed positionally, or the tenant scope is silently dropped.
          const redirects = await db.crud.find("redirects", {}, { limit: 100, ...systemScope });
          if (redirects.success && redirects.data) {
            for (const r of redirects.data) {
              // The redirects schema uses `source`/`target` (read by handle-redirects via
              // `redirectsMV`); `from` was a legacy spelling. Reading only `from` wrote
              // every redirect under the single key `redirect:undefined`.
              const sourcePath = r.source || r.from;
              if (!sourcePath) continue;
              const rTenant = r.tenantId ?? "global";
              await cacheService.set(
                `redirect:${sourcePath}`,
                r,
                3600,
                rTenant,
                CacheCategory.API,
                ["redirect", `redirect:${sourcePath}`],
              );
            }
          }
        } catch (err: any) {
          logger.debug(
            `Skipping redirect cache warming (collection may not exist yet): ${err.message}`,
          );
        }
      }

      // 4. Predictive Telemetry Warming (v1.2 "Agency OS" Feature)
      // ⚡ NON-BLOCKING: Run in background after a short delay to allow system to settle
      this._telemetryTimer = setTimeout(() => {
        this._telemetryTimer = null;
        if (this._disposed) return;
        this.warmFromTelemetry(db).catch((err) =>
          logger.trace("Predictive warming background error:", err),
        );
      }, 2000);
      this._telemetryTimer.unref?.();

      logger.info(`✨ Cache Warming Complete in ${(performance.now() - start).toFixed(2)}ms`);
      return true;
    } catch (err) {
      // Vite closes its module runner during HMR reloads and dev-server shutdown,
      // and transient DB/socket blips can interrupt a background warm without
      // indicating a broken cache service.
      if (isTransientPlatformError(err)) {
        if (isRuntimeTeardownError(err)) {
          logger.debug("[CacheWarming] Skipped: dev module runner closed during reload/shutdown");
          // The timer belongs to the old module graph. Stop it now instead of
          // retrying every 4 minutes against a closed runner; the next HMR
          // evaluation installs a fresh singleton.
          this.dispose();
        } else {
          logger.debug("[CacheWarming] Skipped due to transient platform error:", err);
        }
      } else {
        logger.error("Failed to warm cache", err);
      }
      return false;
    }
  }

  /**
   * Predictive chunk warm-up — the code-loading half of the behavioral signal.
   *
   * A compiled collection schema names the widget *types* its fields use, and the
   * widget scanner keeps one loader per factory (`scanner.ts`), so the hot-collection
   * signal is a module list and not just a cache-key list. Evaluating those factories
   * costs a few KB each and removes the chunk import from the first editor render of
   * that collection.
   *
   * Deliberately narrow: only schemas already warm in the SDK cache contribute (a
   * peek, never a DB read), and the full catalog is never loaded — the admin widget
   * store still materializes everything when it opens.
   */
  private async preloadHotWidgetChunks(
    tenantId: string,
    hotCollections: Array<{ id: string }>,
  ): Promise<void> {
    if (hotCollections.length === 0) return;
    try {
      const [{ peekReadySchema, widgetNamesOf }, { widgetRegistryService }] = await Promise.all([
        import("@src/services/sdk/namespaces/collections/schema-store"),
        import("@src/services/core/widget-registry-service"),
      ]);

      const names = new Set<string>();
      for (const { id } of hotCollections) {
        const schema = peekReadySchema(tenantId as DatabaseId, id);
        if (!schema) continue;
        for (const name of widgetNamesOf(schema)) names.add(name);
      }
      if (names.size === 0) return;

      await widgetRegistryService.ensureWidgets(names);
      logger.debug(
        `🧠 [PredictiveCache] Preloaded ${names.size} widget chunk(s) named by ${hotCollections.length} hot collection(s)`,
      );
    } catch (err) {
      logger.trace("[PredictiveCache] Widget chunk preload skipped", err);
    }
  }

  /**
   * 🧠 [PredictiveCache] Warm from Behavioral Learning statistics.
   * Proactively pre-warms the cache using in-memory getHotCollections and getHotEntries.
   */
  async warmFromBehavioralLearning(tenantId: string, db: any) {
    // Skip pre-warming during setup — database tables don't exist yet
    if (!isSetupComplete()) {
      logger.trace("[PredictiveCache] Setup not complete, skipping behavioral pre-warming");
      return false;
    }

    try {
      const systemScope = withSystemScope("cache-warming");

      const hotCollections = getHotCollections(tenantId, 10);
      const hotEntries = getHotEntries(tenantId, 20);

      // Same signal, code side: load the widget factories these collections name
      // before an editor opens one of them. Runs even when there is nothing to
      // cache-warm yet, so a cold cache still gets the chunks.
      await this.preloadHotWidgetChunks(tenantId, hotCollections);

      if (hotCollections.length === 0 && hotEntries.length === 0) {
        return false;
      }

      logger.info(
        `🧠 [PredictiveCache] Pre-warming cache from Behavioral Learner for tenant "${tenantId}"`,
      );

      // 1. Warm hot collections in throttled chunks with collection epoch fences
      const CHUNK_SIZE = 3;
      for (let i = 0; i < hotCollections.length; i += CHUNK_SIZE) {
        const chunk = hotCollections.slice(i, i + CHUNK_SIZE);
        await Promise.allSettled(
          chunk.map(async ({ id }) => {
            if (db?.crud?.find) {
              try {
                const epoch = cacheService.getCollectionEpoch(id, tenantId);
                const res = await db.crud.find(
                  id,
                  {},
                  { limit: 50, skipMeta: true, ...systemScope },
                );
                // If a mutation occurred while find was in-flight, discard stale snapshot
                if (cacheService.getCollectionEpoch(id, tenantId) !== epoch) {
                  return;
                }
                if (res?.success && res.data) {
                  const listData = Array.isArray(res.data) ? res.data : [];
                  const payload = { success: true, data: listData };
                  const defaultKey = `collection:${id}:find:default_50:published`;
                  const defaultKeyAll = `collection:${id}:find:default_50`;
                  const tags = ["collection", `collection:${id}`];
                  await Promise.all([
                    cacheService.set(
                      defaultKey,
                      payload,
                      300,
                      tenantId,
                      CacheCategory.COLLECTION,
                      tags,
                    ),
                    cacheService.set(
                      defaultKeyAll,
                      payload,
                      300,
                      tenantId,
                      CacheCategory.COLLECTION,
                      tags,
                    ),
                  ]);
                }
              } catch {
                logger.trace(
                  `[PredictiveCache] Skipping collection "${id}" — table may not exist yet`,
                );
              }
            }
          }),
        );
        // Yield event loop between chunks
        await new Promise((r) => setTimeout(r, 0));
      }

      // 2. Warm hot entries in throttled chunks
      for (let i = 0; i < hotEntries.length; i += CHUNK_SIZE) {
        const chunk = hotEntries.slice(i, i + CHUNK_SIZE);
        await Promise.allSettled(
          chunk.map(async ({ collectionId, entryId }) => {
            if (db?.crud?.findOne) {
              try {
                const epoch = cacheService.getCollectionEpoch(collectionId, tenantId);
                const docRes = await db.crud.findOne(
                  collectionId,
                  { _id: entryId },
                  { tenantId, ...systemScope },
                );
                if (cacheService.getCollectionEpoch(collectionId, tenantId) !== epoch) {
                  return;
                }
                if (docRes?.success && docRes.data) {
                  const item = Array.isArray(docRes.data) ? docRes.data[0] : docRes.data;
                  const payload = { success: true, data: item };
                  const listPayload = { success: true, data: [item] };
                  const keyPublished = `collection:${collectionId}:${entryId}:published`;
                  const keyAll = `collection:${collectionId}:${entryId}`;
                  const keyFindId = `collection:${collectionId}:find:id:${entryId}`;
                  const tags = ["collection", `collection:${collectionId}`, `doc:${entryId}`];
                  await Promise.all([
                    cacheService.set(
                      keyPublished,
                      payload,
                      300,
                      tenantId,
                      CacheCategory.COLLECTION,
                      tags,
                    ),
                    cacheService.set(
                      keyAll,
                      payload,
                      300,
                      tenantId,
                      CacheCategory.COLLECTION,
                      tags,
                    ),
                    cacheService.set(
                      keyFindId,
                      listPayload,
                      300,
                      tenantId,
                      CacheCategory.COLLECTION,
                      tags,
                    ),
                  ]);
                }
              } catch {
                logger.trace(`[PredictiveCache] Skipping entry "${entryId}" in "${collectionId}"`);
              }
            }
          }),
        );
        await new Promise((r) => setTimeout(r, 0));
      }

      return true;
    } catch (err: any) {
      logger.trace(`[PredictiveCache] Behavioral learning pre-warming skipped: ${err.message}`);
      return false;
    }
  }

  /**
   * 🧠 ENTERPRISE: Predictive Telemetry Warming
   * Warms the cache from in-memory behavioral learning data across all tracked tenants.
   */
  async warmFromTelemetry(db: any) {
    const tenantIds = getTrackedTenantIds();
    const targets = tenantIds.length > 0 ? tenantIds : ["global"];

    let anyWarmed = false;
    for (const tenantId of targets) {
      const warmed = await this.warmFromBehavioralLearning(tenantId, db);
      if (warmed) anyWarmed = true;
    }

    if (anyWarmed) {
      logger.debug("🧠 [PredictiveCache] Pre-warming complete using Behavioral Learner data.");
      return;
    }

    logger.trace(
      "[PredictiveCache] Behavioral maps empty — telemetry warming skipped (records accumulate after first page loads).",
    );
  }

  /**
   * Compatibility wrapper for initialization hook.
   * Also schedules a periodic 4-minute L1 re-warm so the cacheService L1
   * never goes cold during quiet production periods (the `collection:` TTL is
   * 5 min — running slightly earlier prevents the empty-L1 miss cycle).
   */
  async initialize(db: any) {
    this._disposed = false;
    const result = await this.warmCriticalPaths(db);

    // 🚀 PERIODIC RE-WARM: keep L1 hot for quiet servers.
    // unref() so this timer never prevents clean process exit.
    const REWARM_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes
    if (this._rewarmTimer) clearInterval(this._rewarmTimer);
    this._rewarmTimer = setInterval(() => {
      if (this._disposed || this._isWarming) return;
      this._isWarming = true;
      this.warmCriticalPaths(db)
        .catch((err) => logger.trace("[CacheWarming] Periodic re-warm failed (non-fatal):", err))
        .finally(() => {
          this._isWarming = false;
        });
    }, REWARM_INTERVAL_MS);
    if (typeof (this._rewarmTimer as any)?.unref === "function") {
      (this._rewarmTimer as any).unref();
    }

    return result;
  }

  stop(): void {
    this.dispose();
  }
}

/**
 * HMR handoff: Vite re-evaluates this module without necessarily disposing the
 * graph that imported it (DB init holds the service). The previous instance's
 * 4-minute interval would then outlive the module runner and log a spurious
 * "Failed to warm cache". Keep the singleton on a caller-provided store so the
 * new evaluation can reach — and dispose — its predecessor before installing.
 * Exported for the HMR regression test; production uses `globalThis`.
 */
export function installCacheWarmingSingleton(
  store: { __sveltyCacheWarmingService?: CacheWarmingService },
  create: () => CacheWarmingService = () => new CacheWarmingService(),
): CacheWarmingService {
  store.__sveltyCacheWarmingService?.dispose();
  const instance = create();
  store.__sveltyCacheWarmingService = instance;
  return instance;
}

const globalStore = globalThis as typeof globalThis & {
  __sveltyCacheWarmingService?: CacheWarmingService;
};

// Instance export expected by db-init
export const cacheWarmingService = installCacheWarmingSingleton(globalStore);

// Teardown hooks: clear timers before Vite closes the module runner (HMR) or the
// process exits, so a late warm can never log "Failed to warm cache".
if (import.meta.hot) {
  import.meta.hot.dispose(() => cacheWarmingService.dispose());
}
if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("exit", () => cacheWarmingService.dispose());
}
