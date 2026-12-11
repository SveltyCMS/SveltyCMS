/**
 * @file src/content/index.server.ts
 * @description Master Server-Side Entry Point for the SveltyCMS Content System.
 * 🛡️ SECURITY: STRICT server-only module.
 */

/// <reference types="vite/client" />

import { lazyModule } from "@utils/lazy-module";

/** Cached lazy handle to the DB module — one module-registry lookup instead of one per call. */
const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
const loadEngineModule = /* @__PURE__ */ lazyModule(() => import("./engine.server"));
const loadApiSpecModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/system/api-spec-service"),
);
const loadPrewarmModule = /* @__PURE__ */ lazyModule(() => import("./prewarm"));
const loadCollectionOrderModule = /* @__PURE__ */ lazyModule(
  () => import("@utils/collection-order.server"),
);
const loadNavigationCacheService = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/cache-service"),
);
const loadNavigationCacheTypes = /* @__PURE__ */ lazyModule(
  () => import("@src/databases/cache/types"),
);
const isTest = !!(
  (typeof process !== "undefined" &&
    (process.env.NODE_ENV === "test" || !!process.env.VITEST || !!process.env.BUN_TEST)) ||
  import.meta.env?.MODE === "test" ||
  import.meta.env?.TEST ||
  (typeof globalThis !== "undefined" &&
    ((globalThis as { vitest?: unknown }).vitest ||
      (globalThis as { vi?: unknown }).vi ||
      (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ ||
      (globalThis as { describe?: unknown }).describe ||
      (globalThis as { it?: unknown }).it))
);

// Optional chaining: import.meta.env is undefined outside Vite (plain Node/Bun
// ESM execution), where direct property access would throw a TypeError.
if (!isTest && (import.meta.env?.SSR === false || typeof window !== "undefined")) {
  throw new Error(
    "[SECURITY] content/index.server.ts is a server-only module and was imported on the client. This may expose server secrets!",
  );
}

import { logger } from "@utils/logger";
import { contentStore } from "@stores/content-registry.svelte";
import type {
  DatabaseAdapter,
  QueryFilter,
  FindOptions,
  BaseQueryOptions,
  EntityCreate,
  EntityUpdate,
} from "@src/databases/db-interface";
import type { BaseEntity, ContentNodeOperation, NavigationNode } from "./types";
import { contentSystemBase } from "./index";
import { setNavigationCacheProvider } from "./content-navigation";

// The browser-safe navigation module cannot import the cache/database stack
// (SvelteKit's server-only guard rejects that chain from the root layout). Register
// the real L2 navigation cache here, where it is server-only by construction.
setNavigationCacheProvider({
  async get(key, tenantId) {
    const { cacheService } = await loadNavigationCacheService();
    return (await cacheService.get<NavigationNode[]>(key, tenantId)) ?? null;
  },
  async set(key, value, tenantId) {
    const [{ cacheService }, { CacheCategory }] = await Promise.all([
      loadNavigationCacheService(),
      loadNavigationCacheTypes(),
    ]);
    const tid = tenantId || "global";
    await cacheService.set(key, value, 300, tenantId, CacheCategory.CONTENT, [
      "navigation",
      "navigation:tree",
      `navigation:tree:${tid}`,
    ]);
  },
});

export * from "./types";
export {
  syncContentState,
  detectCompilationDrift,
  detectOrganizationalDrift,
  reconcileOrganizationalManifest,
  ensureCompiledCollectionsFresh,
  beginGuiCompileSession,
  endGuiCompileSession,
  releaseGuiCompileSession,
  shouldSkipWatcherSync,
  type SyncContentReason,
  type SyncContentStateOptions,
  type SyncContentStateResult,
  type SyncContentMetrics,
  type CompilationDriftReport,
  type OrganizationalDriftReport,
} from "./sync-content-state.server";

import { syncContentState } from "./sync-content-state.server";

// Lazy-loaded services (avoid loading on import)
type ContentService = (typeof import("./engine.server"))["contentService"];
type ApiSpecService = (typeof import("@src/services/system/api-spec-service"))["apiSpecService"];
let contentService: ContentService | null = null;
let apiSpecService: ApiSpecService | null = null;
let watcherStarted = false;

async function getServerContentService(): Promise<ContentService> {
  if (!contentService) {
    const mod = await loadEngineModule();
    contentService = mod.contentService;
  }
  return contentService;
}

async function getServerApiSpecService(): Promise<ApiSpecService> {
  if (!apiSpecService) {
    const mod = await loadApiSpecModule();
    apiSpecService = mod.apiSpecService || (mod as unknown as ApiSpecService);
  }
  return apiSpecService;
}

const initPromises = new Map<string | null, Promise<void>>();
const initializedTenants = new Set<string | null>();

export interface ContentInitOptions {
  force?: boolean;
  skipReconciliation?: boolean;
  skipApiSpec?: boolean;
  awaitApiSpec?: boolean;
  incremental?: boolean;
  /** Passed through by seed/setup callers; not consumed by the init coordinator */
  transaction?: unknown;
}

/**
 * Single init coordinator — shared by hooks and direct callers to prevent reload storms.
 */
export async function ensureContentInitialized(
  tenantId: string | null = null,
  options: ContentInitOptions | boolean = {},
  adapter?: DatabaseAdapter,
): Promise<void> {
  const opts: ContentInitOptions = typeof options === "boolean" ? { force: options } : options;
  const isForced = opts.force === true;

  if (isForced) {
    initializedTenants.delete(tenantId);
    initPromises.delete(tenantId);
  } else if (initializedTenants.has(tenantId)) {
    return;
  }

  let initPromise = initPromises.get(tenantId);

  if (!initPromise || isForced) {
    initPromise = (async () => {
      try {
        const { getDb, ensureFullInitialization } = await loadDbModule();

        let db = adapter || getDb();
        if (!db) {
          await ensureFullInitialization();
          db = getDb();
        }
        if (!db) throw new Error("Database not ready for content initialization");

        await syncContentState({
          reason: "boot",
          tenantId,
          adapter: db,
          skipReconciliation: opts.skipReconciliation ?? false,
        });

        contentStore.initState = "initialized";
        contentStore.markInitializedForTenant(tenantId);
        initializedTenants.add(tenantId);

        // 🔥 COLD-REMOVAL: Pre-warm the write-path caches (collection model +
        // field-prep plan + schema cache) so the FIRST write after a boot does
        // not pay the one-time ~10ms (update) / ~2ms (create) lazy-init cost.
        // Strictly best-effort / fire-and-forget: never blocks boot, never
        // writes data, never throws into the init path.
        {
          const prewarmTask = (async () => {
            const { prewarmWritePath } = await loadPrewarmModule();
            return prewarmWritePath(db, tenantId);
          })();
          void prewarmTask.catch((err) => {
            logger.warn("[ContentSystem] write-path prewarm failed (non-fatal)", { error: err });
          });
        }

        // Guard against duplicate watcher registration across tenants / forced
        // re-inits (engine.startContentWatcher is also idempotent as backstop).
        if (
          !watcherStarted &&
          (process.env.NODE_ENV === "development" || process.env.TEST_MODE === "true")
        ) {
          watcherStarted = true;
          try {
            const { startContentWatcher } = await loadEngineModule();
            startContentWatcher();
          } catch (e) {
            logger.warn("Content watcher failed to start", { error: e });
          }
        }

        const shouldGenerateApiSpec = !opts.skipReconciliation && opts.skipApiSpec !== true;
        if (shouldGenerateApiSpec) {
          const apiSpecTask = generateApiSpec(tenantId || "global", true);
          if (opts.awaitApiSpec === true) {
            await apiSpecTask;
          } else {
            // Background task: attach an error handler so a rejection (DB down,
            // cache failure) never surfaces as an unhandled rejection crash.
            void apiSpecTask.catch((err) => {
              logger.error(
                `[ContentSystem] Background API spec generation failed for tenant ${tenantId}:`,
                err,
              );
            });
          }
        }
      } catch (err) {
        logger.error(`[ContentSystem] Init failed for tenant ${tenantId}:`, err);
        initPromises.delete(tenantId);
        throw err;
      }
    })();
    initPromises.set(tenantId, initPromise);
  }

  return initPromise;
}

async function generateApiSpec(tenantId: string = "global", force = false) {
  const apiSpec = await getServerApiSpecService();
  if (force) {
    await apiSpec.invalidateCache(tenantId);
  }
  return apiSpec.generateFullSpec(tenantId);
}

export const contentSystem = {
  ...contentSystemBase,

  initialize(
    tenantId: string | null = null,
    options: ContentInitOptions | boolean = {},
    adapter?: DatabaseAdapter,
  ) {
    return ensureContentInitialized(tenantId, options, adapter);
  },

  async refresh(
    tenantId?: string | null,
    skipReconciliation = false,
    _incremental = false,
    adapter?: DatabaseAdapter,
  ) {
    const { refreshContent } = await loadEngineModule();
    // 🛡️ Benchmark servers: schema mode (see refreshContent) so DB-created
    // benchmark collections bootstrap config files instead of being pruned.
    const mode =
      process.env.TEST_MODE === "true" || process.env.BENCHMARK === "true" ? "schemas" : "full";
    return refreshContent(tenantId, {
      mode,
      adapter,
      skipReconciliation,
    });
  },

  generateApiSpec,

  async find(
    collection: string,
    query: QueryFilter<BaseEntity>,
    options?: FindOptions<BaseEntity> & { adapter?: DatabaseAdapter },
  ) {
    const svc = await getServerContentService();
    return svc.find(collection, query, options);
  },
  async findOne(
    collection: string,
    query: QueryFilter<BaseEntity>,
    options?: FindOptions<BaseEntity> & { adapter?: DatabaseAdapter },
  ) {
    const svc = await getServerContentService();
    return svc.findOne(collection, query, options);
  },
  async insert(
    collection: string,
    data: EntityCreate<BaseEntity>,
    options?: BaseQueryOptions & { adapter?: DatabaseAdapter },
  ) {
    const svc = await getServerContentService();
    return svc.insert(collection, data, options);
  },
  // Adapter contract: crud.update(collection, id, data, options) — id-first.
  async update(
    collection: string,
    id: string,
    data: EntityUpdate<BaseEntity>,
    options?: BaseQueryOptions & { adapter?: DatabaseAdapter },
  ) {
    const svc = await getServerContentService();
    return svc.update(collection, id, data, options);
  },
  // Adapter contract: crud.delete(collection, id, options) — id-first.
  async delete(
    collection: string,
    id: string,
    options?: BaseQueryOptions & { adapter?: DatabaseAdapter },
  ) {
    const svc = await getServerContentService();
    return svc.delete(collection, id, options);
  },

  async getContentStructureFromDatabase(
    format: "flat" | "tree" = "tree",
    tenantId?: string | null,
    adapter?: DatabaseAdapter,
  ): Promise<any[]> {
    const svc = await getServerContentService();
    return svc.getContentStructureFromDatabase(format, tenantId, adapter);
  },

  async reorderContentNodes(items: any[], tenantId?: string | null): Promise<any[]> {
    const svc = await getServerContentService();
    await svc.reorderNodes(items, tenantId);
    const updated = await svc.getContentStructureFromDatabase("flat", tenantId);
    contentStore.batchUpsert(updated);

    const { buildOrganizationalManifestFromNodes, setOrganizationalManifest } =
      await loadCollectionOrderModule();
    const { order, structureNodes } = buildOrganizationalManifestFromNodes(updated);
    await setOrganizationalManifest(order, structureNodes, tenantId ?? null);

    contentStore.updateVersion();
    return updated;
  },

  async upsertContentNodes(
    operations: ContentNodeOperation[],
    tenantId?: string | null,
    adapter?: DatabaseAdapter,
  ) {
    const svc = await getServerContentService();
    return svc.upsertContentNodes(operations, tenantId, adapter);
  },

  async search(query: string, options?: BaseQueryOptions) {
    const svc = await getServerContentService();
    return svc.search(query, options);
  },

  async scanForCollections() {
    const svc = await getServerContentService();
    return svc.scanCompiledCollections();
  },
};

export { contentSystem as default };
