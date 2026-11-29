/**
 * @file src/plugins/init.server.ts
 * @description Server-only plugin boot: settings service wiring + plugin registration.
 *
 * Features:
 * - owns the settings-service factory (`PluginSettingsService`), which pulls
 *   node:crypto — kept out of the browser-reachable `./index` barrel on purpose
 * - registers every plugin, resolves parts for enabled ones, runs migrations
 * - one findMany for the effective enablement map
 */

import { logger } from "@utils/logger";
import { availablePlugins, pluginRegistry, pluginServerRegistry } from "./index";
import { PluginSettingsService } from "./settings";
import type { IDBAdapter } from "@databases/db-interface";
import type { PluginServerModule } from "./types";

// 🚀 SERVER-MODULE GLOB: a LITERAL `import.meta.glob` so Vite/Rolldown bundles
// every plugin's `index.server.ts` as a lazy chunk. The template-literal form
// `import(`./${pluginId}/index.server`)` is not statically analyzable — the
// bundler globs `./**/*/index.server`, matches nothing (warning), and the
// module 404s in production builds (dev-only behavior). The loaders are also
// registered into `pluginServerRegistry` so `registry.ts` (browser-reachable)
// can resolve them without pulling server code into the client graph.
//
// `import.meta.glob` is a Vite-only transform: it is `undefined` under the Bun
// test runner and plain `bun run`, where the glob yields no loaders. That leaves
// `pluginServerRegistry` empty and breaks *lazy* plugin activation there —
// `registry.activatePlugin()` would find no server module and skip the plugin's
// migrations, so plugin-owned collections are never provisioned in-process. The
// `registerRuntimeServerModules()` fallback below restores that path.
//
// ⚠️ The call must stay a LITERAL `import.meta.glob(...)` expression: indirection
// through a variable (e.g. `const glob = (import.meta as …).glob`) hides the
// pattern from Rolldown's transform, so no lazy chunk is emitted and every
// plugin server module 404s in production builds (the runtime fallback then
// imports non-existent `chunks/<plugin>/index.server` paths). Under Bun the
// property is `undefined`, calling it throws, and the try/catch yields `{}` —
// exactly the fallback path above.
const pluginServerModules: Record<string, () => Promise<unknown>> = (() => {
  try {
    return import.meta.glob("./*/index.server.ts") as Record<string, () => Promise<unknown>>;
  } catch {
    /* not a Vite runtime — handled by the runtime fallback */
  }
  return {};
})();

for (const [path, loader] of Object.entries(pluginServerModules)) {
  const id = path.replace(/^\.\/(.*)\/index\.server\.ts$/, "$1");
  registerServerModule(id, loader as () => Promise<PluginServerModule>);
}

/**
 * Register a plugin's `index.server.ts` loader without clobbering a workspace
 * server registered earlier by `registerPluginSlots()` (index.ts).
 *
 * The workspace slot server owns `actions` (read by the `/api/plugins/[pluginId]`
 * dispatcher); `index.server.ts` owns `hooks` + `migrations`. The previous
 * `if (has(id)) continue` dropped the latter for every plugin that ships a
 * `plugin_workspace` server (e.g. unified-data-hub), so its migrations never ran
 * and plugin-owned collections were never provisioned — the connector write then
 * failed on SQL adapters and the suite soft-skipped it.
 */
function registerServerModule(id: string, globLoader: () => Promise<PluginServerModule>): void {
  const existing = pluginServerRegistry.getLoader(id);
  if (!existing) {
    pluginServerRegistry.register(id, globLoader);
    return;
  }
  pluginServerRegistry.register(id, async () => {
    const [slotMod, globMod] = await Promise.all([existing(), globLoader()]);
    return {
      ...globMod,
      ...slotMod,
      actions: slotMod.actions ?? globMod.actions,
      hooks: { ...globMod.hooks, ...slotMod.hooks },
      migrations:
        slotMod.migrations && slotMod.migrations.length > 0
          ? slotMod.migrations
          : globMod.migrations,
    } as PluginServerModule;
  });
}

/**
 * Registers `index.server` loaders when the Vite glob is unavailable (Bun test /
 * Node CLI). Enumerates every `<dir>/index.server.ts` under `src/plugins` on disk
 * and registers a lazy `import()` per plugin. The computed specifier carries
 * `@vite-ignore` so the production bundler leaves it alone — there the glob above
 * is the path. Built by CONCATENATION, not a template literal: esbuild glob-
 * analyzes `import(\`./${id}/index.server\`)` during the worker-bundling hook,
 * matches nothing (`empty-glob` warning — the real files carry the `.ts`
 * extension) and the warning pollutes every build. A non-literal specifier is
 * skipped by that analysis; the runtime import resolves identically.
 * Best-effort and idempotent: already-registered ids are skipped.
 */
async function registerRuntimeServerModules(): Promise<void> {
  if (Object.keys(pluginServerModules).length > 0) return;
  // Server-only module: a Node/Bun runtime is the precondition, not the browser
  // `window` probe — test setups (jsdom) define `window` in-process.
  if (typeof process === "undefined" || !process.versions?.node) return;
  try {
    const [{ readdir, access }, { join }] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
    ]);
    const pluginsDir = join(process.cwd(), "src/plugins");
    let entries;
    try {
      entries = await readdir(pluginsDir, { withFileTypes: true });
    } catch {
      return;
    }

    const dirs = entries.filter((entry) => entry.isDirectory());
    await Promise.all(
      dirs.map(async (entry) => {
        try {
          await access(join(pluginsDir, entry.name, "index.server.ts"));
          const id = entry.name;
          const specifier = "./" + id + "/index.server";
          // Same merge as the glob path — a pre-registered workspace slot server
          // must not hide `index.server.ts` hooks/migrations in the Bun/CLI runtime.
          registerServerModule(id, () =>
            import(/* @vite-ignore */ specifier).then((mod) => mod as PluginServerModule),
          );
        } catch {
          // Plugin has no server module
        }
      }),
    );
    logger.debug("[PluginServerRegistry] Registered runtime server-module loaders");
  } catch (err) {
    logger.debug(
      `[PluginServerRegistry] Runtime loader fallback unavailable: ${(err as Error).message}`,
    );
  }
}

// The registry is browser-reachable and must not import the service module itself
// (node:crypto in the client bundle); it receives a factory instead. Registered at
// module load so the lazy path in `registry.togglePlugin()` works too.
pluginRegistry.setSettingsServiceFactory(
  (dbAdapter: IDBAdapter) => new PluginSettingsService(dbAdapter),
);

/**
 * Initialize plugin system
 * Registers all plugins and runs migrations
 *
 * Called during server startup from src/databases/db.ts
 */
export async function initializePlugins(
  dbAdapter: IDBAdapter,
  tenantId = "default",
): Promise<void> {
  try {
    logger.info("🔌 Initializing plugin system...");

    // 0 & 1. Register runtime loaders and initialize settings service concurrently.
    await Promise.all([
      registerRuntimeServerModules(),
      pluginRegistry.initializeSettings(dbAdapter),
    ]);

    // 1.5 Resolve effective enablement in ONE findMany (warms the L1 cache) —
    // DB state wins, else the plugin's static `metadata.enabled` default.
    const pluginStates = await pluginRegistry.getAllPluginStates(tenantId);
    const enabledById = new Map(pluginStates.map((s) => [String(s.pluginId), s.enabled === true]));
    const defaultEnabledById = new Map(
      availablePlugins
        .filter((p) => Boolean(p?.metadata?.id))
        .map((p) => [p.metadata.id, p.metadata.enabled !== false]),
    );
    const isEnabled = (id: string): boolean =>
      enabledById.has(id) ? enabledById.get(id) === true : (defaultEnabledById.get(id) ?? false);

    // 2. Register all available plugins with per-plugin crash isolation.
    //    Only ENABLED plugins get their server module merged, parts resolved,
    //    and migrations run — default-disabled plugins stay inert until
    //    `togglePlugin` activates them lazily. If any plugin throws during
    //    server-module load, registration, or part resolution, it is logged
    //    and quarantined without aborting CMS boot.
    const parsedConcurrency = parseInt(process.env.EXTENSIONS_STORAGE_MAX_CONCURRENCY || "5", 10);
    const maxConcurrency =
      Number.isFinite(parsedConcurrency) && parsedConcurrency > 0 ? parsedConcurrency : 5;
    const activeIds = new Set<string>();

    for (let i = 0; i < availablePlugins.length; i += maxConcurrency) {
      const chunk = availablePlugins.slice(i, i + maxConcurrency);
      await Promise.all(
        chunk.map(async (plugin) => {
          const pluginId = plugin?.metadata?.id;
          if (!pluginId) {
            logger.error("[PluginInit] Skipping malformed plugin without metadata.id");
            return;
          }
          const active = isEnabled(pluginId);

          try {
            if (active) {
              const loader = pluginServerRegistry.getLoader(pluginId);
              if (loader) {
                const serverMod = await loader();
                if (serverMod.hooks) {
                  plugin.hooks = { ...plugin.hooks, ...serverMod.hooks };
                }
                if (
                  (!plugin.migrations || plugin.migrations.length === 0) &&
                  serverMod.migrations
                ) {
                  plugin.migrations = serverMod.migrations;
                }
                if (serverMod.parts) {
                  plugin.parts = [...(plugin.parts || []), ...serverMod.parts];
                }
              }
            }

            const regResult = await pluginRegistry.register(plugin);
            if (!regResult.success) {
              throw new Error(
                regResult.error?.message || `Failed to register plugin "${pluginId}"`,
              );
            }

            // Resolve discriminated-union parts (schema, routes, capabilities, settings, etc.)
            // for active plugins only. Disabled plugins resolve lazily on enable.
            if (active) {
              pluginRegistry.resolveParts(plugin);
              activeIds.add(pluginId);
            }
          } catch (error) {
            activeIds.delete(pluginId);
            pluginRegistry.unregister(pluginId);
            logger.error(
              `[PluginInit] Plugin "${pluginId}" failed during initialization and has been quarantined`,
              { error, pluginId },
            );
          }
        }),
      );
    }

    // 3. Run migrations for enabled plugins only
    await pluginRegistry.runAllMigrations(dbAdapter, tenantId, activeIds);

    // 3.5 Reconcile plugin capabilities into merged catalog
    await pluginRegistry.reconcileCapabilities();

    // 4. Mark as initialized
    pluginRegistry.markInitialized();

    logger.info("✅ Plugin system initialized");
  } catch (error) {
    logger.error("💥 Failed to initialize plugin system", { error });
    // 🚀 HARDENING: Throw the error to stop the boot process if plugins fail.
    // Incomplete migrations lead to inconsistent state and 500 errors.
    throw error;
  }
}
