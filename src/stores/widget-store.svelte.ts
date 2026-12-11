/**
 * @file src/stores/widget-store.svelte.ts
 * @description Centralized widget state management using Svelte 5 runes.
 *
 * This store handles:
 * - Scanning and loading both core and custom widgets.
 * - Initializing widgets with tenant-specific and database-driven status.
 * - Providing a unified registry for widget functions.
 * - Tracking active widgets and their dependencies.
 */

import type { FieldInstance } from "@src/content/types";
import type { DatabaseAdapter } from "@src/databases/db-interface";
// Removed static imports to prevent circular dependency with widgets
// import { coreModules, customModules } from "@src/widgets/scanner";
import {
  type FieldConfig,
  type WidgetDefinition,
  type WidgetFactory,
  type WidgetRecord,
} from "@src/widgets/types";
import type { Schema, FieldDefinition } from "@src/content/types";
import type { WidgetPlaceholder } from "@widgets/placeholder";
export type { WidgetDefinition, WidgetFactory };
import {
  folderFromWidgetPath,
  validateWidgetNaming,
  type WidgetTier,
} from "@src/widgets/widget-naming";
import { validateWidgetImport } from "@src/widgets/widget-compatibility";
import { logger } from "@utils/logger";
import { clientJsonHeaders } from "@utils/security/client-csrf";

export type WidgetStatus = "active" | "inactive";

/**
 * Registry for all available widget functions
 */
export type WidgetRegistry = WidgetRecord;

export interface CollectionWidgetDependency {
  collectionId: string;
  collectionName: string;
  missingWidgets: string[];
  optionalWidgets: string[];
  requiredWidgets: string[];
}

class WidgetState {
  widgets = $state.raw<Record<string, FieldInstance>>({});
  widgetFunctions = $state.raw<WidgetRegistry>({});
  coreWidgets = $state.raw<string[]>([]);
  customWidgets = $state.raw<string[]>([]);
  marketplaceWidgets = $state.raw<string[]>([]);
  activeWidgets = $state.raw<string[]>([]);
  dependencyMap = $state.raw<Record<string, string[]>>({});

  tenantId = $state<string>("default");
  isLoaded = $state(false);
  loading = $state(false);
  private initPromise: Promise<void> | null = null;
  private initAbortController: AbortController | null = null;
  healthStatus = $state<"healthy" | "unhealthy" | "initializing">("initializing");
  lastHealthCheck = $state<number | undefined>(undefined);

  /** Memoized O(1) lookup sets — avoids rebuilding `new Set()` or O(N) `.includes()` per check. */
  activeWidgetSet = $derived(new Set(this.activeWidgets));
  coreWidgetSet = $derived(new Set(this.coreWidgets));

  // --- Analysis Helpers (Private) ---
  private extractWidgetType(field: FieldDefinition): string | null {
    if (typeof field === "object" && field !== null) {
      if ("__widgetName" in field) return (field as WidgetPlaceholder).__widgetName;
      if ("type" in field && typeof field.type === "string") return field.type;
      if ("widget" in field && field.widget && typeof field.widget === "object") {
        const widget = field.widget as { Name?: string; __widgetName?: string };
        if (widget.Name) return widget.Name;
        if (widget.__widgetName) return widget.__widgetName;
      }
    }
    return null;
  }

  // Recursive field analyzer
  private analyzeFields(fields: FieldDefinition[], required: Set<string>, optional: Set<string>) {
    for (const field of fields) {
      const widgetType = this.extractWidgetType(field);
      if (widgetType) {
        const isRequired =
          typeof field === "object" && field !== null && "required" in field
            ? (field as { required?: boolean }).required
            : true;
        if (isRequired) {
          required.add(widgetType);
        } else {
          optional.add(widgetType);
        }
      }
      if (typeof field === "object" && field !== null) {
        const nested = (field as { fields?: FieldDefinition[] }).fields;
        if ("fields" in field && Array.isArray(nested)) {
          this.analyzeFields(nested, required, optional);
        }
      }
    }
  }

  // --- Public Analysis Methods ---

  analyzeCollection(schema: Schema): CollectionWidgetDependency {
    const requiredSet = new Set<string>();
    const optionalSet = new Set<string>();
    this.analyzeFields(schema.fields || [], requiredSet, optionalSet);
    const requiredWidgets = Array.from(requiredSet);
    const optionalWidgets = Array.from(optionalSet);
    const activeSet = this.activeWidgetSet;

    return {
      collectionId: schema._id as string,
      collectionName: schema.name || "Unknown",
      requiredWidgets,
      optionalWidgets,
      missingWidgets: requiredWidgets.filter((w) => !activeSet.has(w)),
    };
  }

  validateCollections(schemas: Schema[]) {
    const analyses = schemas.map((s) => this.analyzeCollection(s));
    const valid = analyses.filter((a) => a.missingWidgets.length === 0);
    const invalid = analyses.filter((a) => a.missingWidgets.length > 0);
    const warnings = invalid.map(
      (a) => `Collection "${a.collectionName}" is missing widgets: ${a.missingWidgets.join(", ")}`,
    );

    return { valid, invalid, warnings };
  }

  async initialize(tenantId = "default", dbAdapter?: DatabaseAdapter | null) {
    const wsLogger = logger.channel("WidgetStore");
    wsLogger.debug(`initialize called for tenant: ${tenantId}. isLoaded: ${this.isLoaded}`);
    // 🛡️ Server-side only: skip widget loading during setup wizard.
    // The check is read from globalThis on purpose — `@utils/setup-check-fast`
    // needs node:fs / process.cwd(), and importing it (even dynamically, as this
    // used to) ships those builtins into the client bundle where the browser
    // cannot fetch `node:*`. `setup-check-fast` publishes the function on the
    // server; when it is absent (browser, plain scripts) setup is treated as
    // complete — the same behaviour this guard had client-side.
    if (typeof window === "undefined") {
      const setupCheck = (globalThis as { __SVELTY_SETUP_CHECK__?: () => boolean })
        .__SVELTY_SETUP_CHECK__;
      if (setupCheck && !setupCheck()) {
        wsLogger.trace("setup NOT complete, exiting initialize early.");
        return;
      }
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    if (this.isLoaded && this.tenantId === tenantId && !dbAdapter) {
      return;
    }

    this.loading = true;
    this.tenantId = tenantId;
    this.initAbortController?.abort();
    const controller = new AbortController();
    this.initAbortController = controller;

    this.initPromise = (async () => {
      wsLogger.debug(`Starting internal init promise for tenant: ${tenantId}`);
      try {
        if (typeof process !== "undefined" && process.env.VERBOSE_TESTS === "true") {
          wsLogger.info(`Initializing for tenant: ${tenantId}`);
        }
        // 1 & 2. Load widget factories AND active-widget status concurrently (eliminates boot waterfall).
        const loadActiveWidgets = async (): Promise<string[]> => {
          if (dbAdapter) {
            const activeRes = await dbAdapter.system.widgets.getActiveWidgets();
            return activeRes.success ? (activeRes.data ?? []).map((w) => w.name) : [];
          }
          if (typeof window !== "undefined") {
            const headers: Record<string, string> = {};
            if (tenantId && tenantId !== "default") {
              headers["X-Tenant-ID"] = tenantId;
            }
            const res = await fetch("/api/widgets/active", {
              headers,
              signal: controller.signal,
            });
            if (res.ok) {
              const data = await res.json();
              return (data.widgets || []).map((w: { name: string }) => w.name);
            }
          }
          return [];
        };

        const [scanner, activeWidgetNames] = await Promise.all([
          import("@src/widgets/scanner").then(async (mod) => {
            if (typeof mod.loadWidgetFactories === "function") {
              await mod.loadWidgetFactories();
            }
            return mod;
          }),
          loadActiveWidgets(),
        ]);
        if (controller.signal.aborted) return;
        const { coreModules, customModules, marketplaceModules } = scanner;

        const newWidgetFunctions: WidgetRegistry = {};
        const newCoreWidgets: string[] = [];
        const newCustomWidgets: string[] = [];
        const newMarketplaceWidgets: string[] = [];
        const newDependencyMap: Record<string, string[]> = {};

        wsLogger.trace(`Core modules available: ${Object.keys(coreModules).length}`);
        wsLogger.trace(`Custom modules available: ${Object.keys(customModules).length}`);
        wsLogger.trace(
          `Marketplace modules available: ${Object.keys(marketplaceModules || {}).length}`,
        );

        const registerTier = (
          modules: Record<string, unknown>,
          tier: WidgetTier,
          bucket: string[],
        ) => {
          for (const [path, module] of Object.entries(modules)) {
            const folder = folderFromWidgetPath(path);
            if (!folder) continue;

            try {
              wsLogger.trace(`Processing ${tier} module at ${path}`);
              const fn = (module as { default: WidgetFactory }).default;
              if (typeof fn !== "function") {
                wsLogger.warn(
                  `Module at ${path} default export is NOT a function: ${typeof fn}. Keys: ${Object.keys(module || {})}`,
                );
                continue;
              }

              const naming = validateWidgetNaming(folder, fn.Name, tier);
              for (const w of naming.warnings) {
                logger.warn(`[WidgetStore] ${tier} "${folder}": ${w}`);
              }
              if (!naming.ok) {
                logger.error(
                  `[WidgetStore] Refusing ${tier} widget at ${path}: ${naming.errors.join("; ")}`,
                );
                continue;
              }

              const compat = validateWidgetImport(
                {
                  Name: naming.name,
                  version: (fn as { version?: string }).version,
                  sveltycms: (fn as { sveltycms?: string }).sveltycms,
                  validationSchema: (fn as { validationSchema?: unknown }).validationSchema ?? true,
                },
                { tier },
              );
              for (const w of compat.warnings) {
                logger.warn(`[WidgetStore] ${tier} "${folder}": ${w}`);
              }
              if (!compat.ok) {
                logger.error(
                  `[WidgetStore] Refusing ${tier} widget at ${path}: ${compat.errors.join("; ")}`,
                );
                continue;
              }

              const widgetName = naming.name;
              if (typeof process !== "undefined" && process.env.BENCHMARK_DEBUG === "true") {
                logger.debug(
                  `[WidgetStore] Registered ${tier} widget: ${widgetName} (has modifyRequest: ${!!fn.modifyRequest})`,
                );
              }
              fn.Name = widgetName;
              fn.__widgetType = tier;

              // Register under factory Name only (schemas use widget: { Name: "…" })
              newWidgetFunctions[widgetName] = fn;
              bucket.push(widgetName);

              const deps = (fn as WidgetFactory).__dependencies;
              if (deps && Array.isArray(deps) && deps.length > 0) {
                newDependencyMap[widgetName] = deps;
              }
            } catch (err) {
              logger.error(`[WidgetStore] Failed to load ${tier} widget at ${path}:`, err);
            }
          }
        };

        registerTier(coreModules, "core", newCoreWidgets);
        registerTier(customModules, "custom", newCustomWidgets);
        // Marketplace packages discovered via Vite glob (optional dir)
        if (marketplaceModules && Object.keys(marketplaceModules).length > 0) {
          registerTier(marketplaceModules, "marketplace", newMarketplaceWidgets);
        }

        this.widgetFunctions = newWidgetFunctions;
        this.coreWidgets = newCoreWidgets;
        this.customWidgets = newCustomWidgets;
        this.marketplaceWidgets = newMarketplaceWidgets;
        this.dependencyMap = newDependencyMap;

        // Normalize and merge core (activeWidgetNames already loaded concurrently above)
        const normalizedActive = activeWidgetNames
          .map((name) => {
            if (this.widgetFunctions[name]) {
              return name;
            }
            const camelCase = name.charAt(0).toLowerCase() + name.slice(1);
            if (this.widgetFunctions[camelCase]) {
              return camelCase;
            }
            const lowerCase = name.toLowerCase();
            if (this.widgetFunctions[lowerCase]) {
              return lowerCase;
            }
            return null;
          })
          .filter((name): name is string => name !== null);

        // IMPORTANT: Core widgets are ALWAYS active and cannot be deactivated
        // Merge core widgets with active widgets from database
        const allActiveWidgets = [...new Set([...normalizedActive, ...newCoreWidgets])];

        this.activeWidgets = allActiveWidgets;

        // Create instances
        const newWidgets: Record<string, FieldInstance> = {};
        for (const [name, fn] of Object.entries(this.widgetFunctions)) {
          // Cast to any first to bypass complex union mismatch if necessary, or better, to its known factory signature
          newWidgets[name] = (fn as WidgetFactory)({ label: name });
        }
        this.widgets = newWidgets;

        this.isLoaded = true;
        this.healthStatus = "healthy";
        this.lastHealthCheck = Date.now();

        if (typeof process !== "undefined" && process.env.VERBOSE_TESTS === "true") {
          logger.info(
            `[WidgetStore] Initialized: ${this.coreWidgets.length} core, ${this.customWidgets.length} custom widgets.`,
          );
        }
      } catch (e) {
        const isAbort =
          e instanceof Error &&
          (e.name === "AbortError" ||
            e.message.includes("NetworkError") ||
            e.message.includes("Load failed") ||
            e.message.includes("Fetch API cannot load"));
        if (isAbort) {
          logger.debug("[WidgetStore] Initialization aborted by navigation:", e);
          return;
        }
        this.healthStatus = "unhealthy";
        this.isLoaded = true; // Prevent infinite spinner — show empty state
        logger.error("[WidgetStore] Initialization failed:", e);
      } finally {
        this.loading = false;
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async updateStatus(name: string, status: WidgetStatus, tenantId?: string | null) {
    const targetTenant = tenantId || this.tenantId;
    const active = status === "active";

    if (active && isWidgetCore(name)) {
      return; // Core always active
    }

    if (!(active || canDisableWidget(name))) {
      throw new Error(`Cannot disable widget ${name}: other widgets depend on it`);
    }

    if (active) {
      const deps = getWidgetDependencies(name);
      const inactiveDeps = deps.filter((dep) => !isWidgetActive(dep));
      if (inactiveDeps.length > 0) {
        throw new Error(
          `Cannot activate widget ${name}: missing dependencies: ${inactiveDeps.join(", ")}`,
        );
      }
    }

    // Update DB
    try {
      await this.updateInDatabase(name, active, targetTenant);

      // Update state immutably so `$state.raw` notifies subscribers
      if (active) {
        if (!this.activeWidgetSet.has(name)) {
          this.activeWidgets = [...this.activeWidgets, name];
        }
      } else {
        this.activeWidgets = this.activeWidgets.filter((w) => w !== name);
      }

      if (typeof process !== "undefined" && process.env.VERBOSE_TESTS === "true") {
        logger.info(`[WidgetStore] Widget '${name}' status changed to '${status}'`);
      }
    } catch (e) {
      logger.error(`[WidgetStore] Failed to update status for ${name}:`, e);
      throw e;
    }
  }

  async updateConfig(name: string, config: Record<string, unknown>) {
    const currentFn = this.widgetFunctions[name];
    if (!currentFn || typeof currentFn !== "function") {
      return;
    }

    const updatedFn = Object.assign(
      (cfg: Record<string, unknown>) =>
        (currentFn as WidgetFactory)({ ...config, ...cfg } as FieldConfig),
      currentFn,
    );

    // Immutable shallow replacements so `$state.raw` propagates config updates reactively
    this.widgetFunctions = { ...this.widgetFunctions, [name]: updatedFn };
    this.widgets = { ...this.widgets, [name]: updatedFn({ label: name }) };
  }

  async reload(tenantId?: string | null) {
    this.initAbortController?.abort();
    this.initAbortController = null;
    this.initPromise = null;
    this.isLoaded = false;
    await this.initialize(tenantId || this.tenantId);
  }

  private async updateInDatabase(name: string, active: boolean, tenantId: string) {
    if (typeof window !== "undefined") {
      const res = await fetch("/api/widgets/status", {
        method: "POST",
        headers: {
          ...clientJsonHeaders(),
          "X-Tenant-ID": tenantId,
        },
        body: JSON.stringify({ widgetName: name, isActive: active }),
      });
      if (!res.ok) {
        throw new Error("Database sync failed");
      }
    }
  }
  /**
   * Compatibility alias for widget registry lookup.
   * Used by benchmarks and legacy components.
   */
  getWidgetModule(name: string | { label: string }): WidgetFactory | undefined {
    const widgetName = typeof name === "string" ? name : name.label;
    // Normalize name to PascalCase if not found as-is
    if (this.widgetFunctions[widgetName]) return this.widgetFunctions[widgetName] as WidgetFactory;

    const pascalName = widgetName.charAt(0).toUpperCase() + widgetName.slice(1);
    return this.widgetFunctions[pascalName] as WidgetFactory;
  }
}

const widgetStateInstance = new WidgetState();
const boundMethodCache = new Map<string | symbol, (...args: unknown[]) => unknown>();

/**
 * Single export for both store state and widget factory functions.
 * Enables widgets.Date(), widgets.Group(), etc. in collection schemas while keeping store methods.
 * Bound methods are cached once per property instead of allocating on every access.
 */
export const widgets = new Proxy(widgetStateInstance, {
  get(target, prop: string) {
    const own = (target as unknown as Record<string, unknown>)[prop];
    if (own !== undefined) {
      if (typeof own === "function") {
        let bound = boundMethodCache.get(prop);
        if (!bound) {
          bound = (own as (...args: unknown[]) => unknown).bind(target);
          boundMethodCache.set(prop, bound);
        }
        return bound;
      }
      return own;
    }
    // Fallback to widget functions
    const fn = target.widgetFunctions[prop];
    if (fn) return fn;

    // Support camelCase fallback for common widget lookups
    const pascalName = prop.charAt(0).toUpperCase() + prop.slice(1);
    return target.widgetFunctions[pascalName];
  },
}) as WidgetState & Record<string, WidgetFactory>;

// --- Helper Functions ---

export function getWidget(name: string) {
  return widgetStateInstance.widgets[name];
}

export function getWidgetFunction(name: string) {
  return widgetStateInstance.widgetFunctions[name];
}

export function isWidgetActive(name: string): boolean {
  return widgetStateInstance.activeWidgetSet.has(name);
}

export function isWidgetCore(name: string): boolean {
  return widgetStateInstance.coreWidgetSet.has(name);
}

export function getWidgetDependencies(name: string): string[] {
  return widgetStateInstance.dependencyMap[name] || [];
}

export function canDisableWidget(name: string): boolean {
  if (isWidgetCore(name)) {
    return false;
  }
  const activeSet = widgetStateInstance.activeWidgetSet;
  for (const [widgetName, deps] of Object.entries(widgetStateInstance.dependencyMap)) {
    if (deps.includes(name) && activeSet.has(widgetName)) {
      return false;
    }
  }
  return true;
}

// HMR
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    widgetStateInstance.reload();
  });
}
