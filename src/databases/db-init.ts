/**
 * @file src/databases/db-init.ts
 * @description 🚀  Topological Service Registry with Health Integration.
 */

import { logger } from "@utils/logger";
import { getGlobal, setGlobal } from "@src/utils/native-utils";
import type { IDBAdapter } from "./db-interface";
import { withSystemScope } from "./system-tenant-scope";
import { lazyModule } from "@utils/lazy-module";

export interface DBInitPlugin {
  id: string;
  dependencies?: string[];
  critical?: boolean;
  initialize(adapter: IDBAdapter): Promise<void>;
}

export class DBPluginRegistry {
  private plugins: Map<string, DBInitPlugin> = new Map();
  private initialized: Set<string> = new Set();

  public register(plugin: DBInitPlugin): void {
    if (this.plugins.has(plugin.id)) {
      logger.info(`[DB Registry] Plugin '${plugin.id}' is already registered. Overwriting.`);
    }
    this.plugins.set(plugin.id, plugin);
  }

  public reset(): void {
    this.plugins.clear();
    this.initialized.clear();
    logger.info("[DB Registry] Plugin registry reset.");
  }

  public async bootAll(adapter: IDBAdapter): Promise<void> {
    logger.info(`[DB Registry] Booting ${this.plugins.size} services (event-driven DAG)...`);
    this.initialized.clear();

    const pending = new Map(this.plugins);
    const running = new Set<string>();
    let criticalError: Error | null = null;

    await new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => {
        if (!criticalError) {
          criticalError = err;
          reject(err);
        }
      };

      const scheduleReady = () => {
        if (criticalError) return;
        if (pending.size === 0 && running.size === 0) {
          resolve();
          return;
        }

        let launched = false;
        for (const [id, plugin] of pending) {
          const deps = plugin.dependencies;
          if (!deps || deps.every((d) => this.initialized.has(d))) {
            pending.delete(id);
            running.add(id);
            launched = true;

            void (async () => {
              try {
                logger.debug(`[DB Registry] Initializing service: ${plugin.id}...`);
                await plugin.initialize(adapter);
                this.initialized.add(plugin.id);
                logger.debug(`[DB Registry] Initialized: ${plugin.id}`);
              } catch (error) {
                logger.error(`[DB Registry] Failed to initialize ${plugin.id}:`, error);
                if (plugin.critical) {
                  fail(
                    new Error(
                      `CRITICAL BOOT FAILURE: Service '${plugin.id}' failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
                    ),
                  );
                  return;
                }
                this.initialized.add(plugin.id);
              } finally {
                running.delete(id);
                scheduleReady();
              }
            })();
          }
        }

        if (!launched && running.size === 0 && pending.size > 0) {
          const remaining = Array.from(pending.keys()).join(", ");
          fail(
            new Error(
              `[DB Registry] Circular dependency or missing services detected: ${remaining}`,
            ),
          );
        }
      };

      scheduleReady();
    });

    logger.info("[DB Registry] System services online.");
  }
}

export const dbPluginRegistry = new DBPluginRegistry();

const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

// 🟢 Bun/Node compatibility: Shim `node:v8` for the `bson` package
// so MongoDB adapter works under Bun without requiring Node.js/vitest.
import "@utils/v8-shim";

/**
 * 🚀 AGNOSTIC CORE: Loads the physical database adapter based on config.
 */
async function createAdapterInstance(type: string, cfg: any): Promise<IDBAdapter> {
  if (type === "sqlite") {
    const { SQLiteAdapter } = await import("./sqlite/sqlite-adapter");
    return new SQLiteAdapter(cfg);
  } else if (type === "postgresql") {
    const { PostgreSQLAdapter } = await import("./postgresql/postgres-adapter");
    return new PostgreSQLAdapter(cfg);
  } else if (type === "mariadb") {
    const { MariaDBAdapter } = await import("./mariadb/mariadb-adapter");
    return new MariaDBAdapter(cfg);
  } else if (type === "mongodb") {
    const { MongoDBAdapter } = await import("./mongodb/mongo-db-adapter");
    return new MongoDBAdapter(cfg);
  }
  throw new Error(`Unsupported database type: ${type}`);
}

/**
 * 🚀 AGNOSTIC CORE: Loads the physical database adapter based on config.
 */
export async function loadAdapters(config: any): Promise<IDBAdapter | null> {
  // 🚀 RESILIENT RESOLUTION: Support all casing and environment sources
  const type = (
    config?.DB_TYPE ||
    config?.type ||
    config?.DATABASE_ENGINE ||
    process.env.DATABASE_ENGINE ||
    process.env.DB_TYPE ||
    "sqlite"
  ).toLowerCase();

  logger.debug(`[DB Init] Loading ${type} adapter...`);

  try {
    const primary = await createAdapterInstance(type, config);

    // 🚀 READ-REPLICA SPLITTING (2027 Architecture):
    // If readReplicas are specified in config or environment variables, load replica instances
    // and wrap in high-performance ReplicaRouterAdapter with Read-Your-Writes consistency.
    let replicaConfigs: any[] | null = config?.readReplicas ?? null;
    if (!replicaConfigs && process.env.DB_READ_REPLICAS) {
      try {
        replicaConfigs = JSON.parse(process.env.DB_READ_REPLICAS);
      } catch {
        logger.warn("[DB Init] Failed to parse DB_READ_REPLICAS JSON env var");
      }
    }

    if (Array.isArray(replicaConfigs) && replicaConfigs.length > 0) {
      logger.info(
        `[DB Init] Booting ${replicaConfigs.length} read replica adapters in parallel...`,
      );
      const [replicas, { createReplicaRouterAdapter }] = await Promise.all([
        Promise.all(
          replicaConfigs.map((repCfg) => {
            const mergedCfg =
              typeof repCfg === "string" ? { ...config, host: repCfg } : { ...config, ...repCfg };
            return createAdapterInstance(type, mergedCfg);
          }),
        ),
        import("./core/replica-router"),
      ]);
      return createReplicaRouterAdapter(primary, replicas, config?.replicaSettings);
    }

    return primary;
  } catch (err: any) {
    logger.error(`[DB Init] Failed to load adapter for ${type}:`, {
      message: err.message,
      stack: err.stack,
      error: err,
    });
    return null;
  }
}

/**
 * 🚀 AGNOSTIC CORE: Main entry point for initializing all system services.
 */
export async function initializeDatabase(adapter: IDBAdapter): Promise<void> {
  const [
    { setSystemState, getSystemState, updateServiceHealth, startServiceInitialization },
    { isSetupComplete },
  ] = await Promise.all([
    import("@src/stores/system/state.svelte.ts"),
    import("../utils/server/setup-check"),
  ]);

  const setupComplete = isSetupComplete();

  if (!setupComplete) {
    logger.info("[DB Init] Fresh install detected. Entering SETUP mode.");

    // 1. Critical Base Setup
    dbPluginRegistry.register({
      id: "base",
      critical: true,
      initialize: async (adapter) => {
        startServiceInitialization("database");
        // For setup, we only need basic system tables
        const target = adapter as any;
        if (typeof target.ensureSystem === "function") await target.ensureSystem();
        updateServiceHealth("database", "healthy", "Database service ready (SETUP mode)");
      },
    });

    // 2. Critical Auth Setup
    dbPluginRegistry.register({
      id: "auth",
      dependencies: ["base"],
      critical: true,
      initialize: async (adapter) => {
        startServiceInitialization("auth");
        const [{ Auth }, { getDefaultSessionStore }] = await Promise.all([
          import("./auth"),
          import("./auth/session-manager"),
        ]);
        try {
          (adapter as any).authService = new Auth(adapter, getDefaultSessionStore());
        } catch (e: any) {
          logger.error(`[DB Init] Auth service assignment failed: ${e?.message || e}`);
        }
        updateServiceHealth("auth", "healthy", "Auth service ready (SETUP mode)");
      },
    });

    // 3. Skip non-critical services
    const skipped: any[] = ["media", "widgets", "themeManager", "search", "contentSystem", "cache"];
    for (const s of skipped) {
      updateServiceHealth(s, "skipped", "Skipped during setup phase");
    }

    setSystemState("SETUP", "System awaiting configuration");
    logger.info(`[DB Init] System entered SETUP mode.`);

    // Bootstrap critical setup services
    await dbPluginRegistry.bootAll(adapter);
    return;
  }

  // 1. Base Setup (Critical)
  dbPluginRegistry.register({
    id: "base",
    critical: true,
    initialize: async (adapter) => {
      startServiceInitialization("database");

      // Migrations for SQLite run inside adapter.provision() (via ensure* below);
      // PostgreSQL/MariaDB run them in their connect() implementations.
      const target = adapter as any;
      if (typeof target.ensureAuth === "function") await target.ensureAuth();
      if (typeof target.ensureSystem === "function") await target.ensureSystem();

      updateServiceHealth("database", "healthy", "Database initialized and migrated");
    },
  });

  // 2. Settings (Critical)
  dbPluginRegistry.register({
    id: "settings",
    dependencies: ["base"],
    critical: true,
    initialize: async (adapter) => {
      await loadSettingsFromDB(adapter, true);
    },
  });

  // Cache Service (Critical)
  dbPluginRegistry.register({
    id: "cache",
    dependencies: ["base"],
    critical: true,
    initialize: async (adapter) => {
      startServiceInitialization("cache");
      const [{ cacheService }, { loadPrivateConfig }] = await Promise.all([
        import("./cache/cache-service"),
        import("./config-state"),
      ]);
      const config = await loadPrivateConfig();
      await cacheService.initialize(config);
      updateServiceHealth("cache", "healthy", "Cache service online");

      // Warm critical paths on startup in background (setupComplete is already verified true above).
      startServiceInitialization("cacheWarming");
      import("./cache/cache-warming-service")
        .then(({ cacheWarmingService }) => cacheWarmingService.initialize(adapter))
        .then(() => {
          updateServiceHealth("cacheWarming", "healthy", "Cache warming complete");
        })
        .catch((err) => {
          logger.trace("Cache warming failed:", err);
          // Non-fatal: warming is best-effort. Mark healthy so readiness is released —
          // a cold cache is recoverable, an infinitely-unready pod is not.
          updateServiceHealth("cacheWarming", "healthy", "Cache warming skipped (non-fatal)");
        });
    },
  });

  // 3. Auth Service
  dbPluginRegistry.register({
    id: "auth",
    dependencies: ["base"],
    critical: true,
    initialize: async (adapter) => {
      startServiceInitialization("auth");
      const [{ Auth }, { getDefaultSessionStore }] = await Promise.all([
        import("./auth"),
        import("./auth/session-manager"),
      ]);
      (adapter as any).authService = new Auth(adapter, getDefaultSessionStore());
      updateServiceHealth("auth", "healthy", "Auth service online");
    },
  });

  // 3b. Built-in role set reconciliation (non-critical, idempotent).
  // seedRoles() runs during setup only, so a role added to the catalog later
  // (reviewer, guest) is missing on every upgraded installation — a workflow
  // step with `requiredRole: "reviewer"` was then unsatisfiable forever. Boot
  // creates the full catalog and repairs empty permission sets, then upgrades
  // pristine (uncustomised) built-in role permissions; see the module headers.
  dbPluginRegistry.register({
    id: "role-permissions",
    dependencies: ["base"],
    initialize: async (adapter) => {
      const { ensureBuiltinRoleSet, reconcileBuiltinRolePermissions } =
        await import("./auth/role-permissions-reconcile");
      await ensureBuiltinRoleSet(adapter.auth);
      await reconcileBuiltinRolePermissions(adapter.auth);
    },
  });

  // 4. Content System
  dbPluginRegistry.register({
    id: "content",
    dependencies: ["base"],
    critical: true,
    initialize: async (adapter) => {
      startServiceInitialization("contentSystem");
      const { contentSystem } = await loadContentModule();
      await contentSystem.initialize(null, { skipReconciliation: true }, adapter);
      updateServiceHealth("contentSystem", "healthy", "Content system online");

      // 🚀 Pre-warm SDK schema LRU + adapter table registry immediately after content loads.
      // This ensures the first collection create/update hits in-memory cache (zero DDL cost).
      try {
        const [{ contentStore }, { prewarmCollectionSchemas }] = await Promise.all([
          import("@src/stores/content-registry.svelte"),
          import("@src/services/sdk/namespaces/collections/schema-store"),
        ]);
        const schemas = contentStore.getAllCollections(null);
        if (schemas.length > 0) {
          prewarmCollectionSchemas(schemas, adapter, null);
          logger.info(`[DB Init] Pre-warmed ${schemas.length} collection schemas into SDK LRU`);
        }
      } catch (err) {
        logger.warn("[DB Init] Schema pre-warm failed (non-fatal):", err);
      }
    },
  });

  // 5. Media & Assets
  dbPluginRegistry.register({
    id: "media",
    dependencies: ["base"],
    initialize: async (adapter) => {
      startServiceInitialization("media");
      const { MediaService } = await import("@src/utils/media/media-service.server");
      (adapter as any).mediaService = new MediaService(adapter);
      updateServiceHealth("media", "healthy", "Media service online");
    },
  });

  // 6. Audit Hooks (Security)
  dbPluginRegistry.register({
    id: "audit-hooks",
    dependencies: ["base"],
    initialize: async (adapter) => {
      const { auditService } = await import("@src/services/security/audit-service");
      auditService.registerHooks(adapter);
    },
  });

  // 7. Theme File Discovery (runs in parallel inside the DAG instead of blocking post-boot)
  dbPluginRegistry.register({
    id: "theme-sync",
    dependencies: ["base"],
    initialize: async (adapter) => {
      try {
        const { syncAllThemeFiles } = await import("@src/services/core/theme-file-sync");
        await syncAllThemeFiles();
      } catch (err) {
        logger.warn("[DB Init] Theme file sync failed (non-fatal):", err);
      }
      try {
        const { ThemeManager } = await import("@src/databases/theme-manager");
        await ThemeManager.getInstance().initialize(adapter);
        updateServiceHealth("themeManager", "healthy", "Theme manager online");
      } catch (err) {
        logger.warn("[DB Init] ThemeManager initialize failed (non-fatal):", err);
      }
    },
  });

  // 8. SEO & Plugins
  dbPluginRegistry.register({
    id: "seo",
    dependencies: ["content"],
    initialize: async (adapter) => {
      const { initializePlugins } = await import("@src/plugins/init.server");
      await initializePlugins(adapter);
    },
  });

  // 🚀 Start the event-driven parallel topological boot
  setSystemState("INITIALIZING", "Starting phased topological boot");
  logger.info(`[DB Init] Starting bootAll...`);
  await dbPluginRegistry.bootAll(adapter);
  logger.info(`[DB Init] bootAll complete.`);

  const services: any[] = [
    "database",
    "auth",
    "cache",
    "media",
    "widgets",
    "themeManager",
    "search",
    "contentSystem",
  ];
  for (const s of services) {
    const current = (getSystemState().services as any)[s];
    if (!current || (current.status !== "healthy" && current.status !== "unhealthy")) {
      updateServiceHealth(s, "healthy", "Phased boot completed");
    }
  }
}

/**
 * 🚀 AGNOSTIC CORE: Loads system settings from the database into memory.
 */
export async function loadSettingsFromDB(adapter: IDBAdapter, force = false): Promise<boolean> {
  try {
    if (!force && getGlobal("__SETTINGS_LOADED__", false)) return true;

    // Load from system_preferences table
    const result = await adapter.crud.findMany<any>(
      "system_preferences",
      {},
      withSystemScope("bootstrap"),
    );
    if (result.success && result.data) {
      const settings: Record<string, any> = {};
      for (const pref of result.data) {
        settings[pref.key] = pref.value;
      }
      setGlobal("__SYSTEM_SETTINGS__", settings);
      setGlobal("__SETTINGS_LOADED__", true);
      return true;
    }
    return false;
  } catch (error) {
    logger.error("[DB Init] Failed to load settings from DB:", error);
    return false;
  }
}

/**
 * 🚀 AGNOSTIC CORE: Compatibility wrapper for runSystemBoot.
 */
export async function runSystemBoot(adapter: IDBAdapter): Promise<void> {
  await initializeDatabase(adapter);
}
