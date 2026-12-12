/**
 * @file src/services/config-service.ts
 * @description Service layer for handling all configuration synchronization logic.
 * Scans files, queries DB, compares states, validates dependencies, and handles import/export.
 *
 * Supports all config resource types: collections, roles, permissions, settings,
 * widgets, themes, webhooks, automations, and workflows.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { dbAdapter } from "@src/databases/db";
import type { Role } from "@src/databases/auth/types";
import type { Widget, Theme } from "@src/databases/db-interface";
import type { DatabaseId } from "@src/content/types";
import { createChecksum } from "@utils/security/checksum";
import { stableSerialize } from "@utils/collection-query-filter-meta";

/**
 * Key-order-stable hash for config-sync comparison.
 *
 * Server databases store `collectionDef` as JSONB, which reorders object keys on
 * round-trip; hashing the raw `JSON.stringify` therefore reports a "changed"
 * collection whose schema is identical, and the sync re-INSERTs it. Hashing the
 * stable serialization (sorted keys) makes source and active agree across every
 * adapter. This hash is only compared in-memory, never persisted or verified.
 */
const syncHash = (data: unknown): string => createChecksum(stableSerialize(data));
import { decodePreferenceValue } from "@utils/preference-value";
import { assertLiveDataWriteAllowed, resolveConfigSyncRoot } from "@utils/benchmark-sandbox";
import { getSchemaPath } from "@src/content/first-collection";
import { lazyModule } from "@utils/lazy-module";
import { invalidatePermissionCache } from "@src/databases/auth/permissions";
import { logger } from "@utils/logger";
import { nowISODateString } from "@utils/date";
import { raise } from "@utils/error-handling";

/** Cached lazy handle to the turbo GET hook — one module-registry lookup instead of one per call. */
const loadHandleTurboGetModule = /* @__PURE__ */ lazyModule(
  () => import("@src/hooks/handle-turbo-get"),
);

/** Cached lazy handle to the content engine — one module-registry lookup instead of one per call. */
const loadContentModule = /* @__PURE__ */ lazyModule(() => import("@src/content/index.server"));

/** Cached lazy handle to the event bus — one module-registry lookup instead of one per call. */
const loadEventBusModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/background/automation/event-bus"),
);

// ---------------------------------------------------------------------------
// Resource Type Registry
// ---------------------------------------------------------------------------

const CONFIG_RESOURCE_TYPES = [
  "collection",
  "role",
  "permission",
  "setting",
  "widget",
  "theme",
  "webhook",
  "automation",
  "workflow",
] as const;
type ConfigResourceType = (typeof CONFIG_RESOURCE_TYPES)[number];

// ---------------------------------------------------------------------------
// Keyword-based secret detection for settings (defense-in-depth)
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERNS = [
  "SECRET",
  "TOKEN",
  "KEY",
  "PASSWORD",
  "ENCRYPTION",
  "JWT",
  "PRIVATE",
  "API_KEY",
  "CREDENTIAL",
  "AUTH_TOKEN",
];

/** Checks whether a setting key looks like it contains secret material. */
function isSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SECRET_KEY_PATTERNS.some((pattern) => upper.includes(pattern));
}

/**
 * Canonical setting projection used on BOTH sides of the sync comparison.
 *
 * Settings are configuration by key/value only: the DB row's `_id`, category,
 * tenant and audit timestamps are adapter bookkeeping, not configuration, and
 * hashing them made every setting report as "updated" right after setup. The
 * value is decoded through the preference codec so the raw row (`"600"` on
 * SQLite) and the typed adapter value (`600`) hash identically — a genuine
 * value change still produces a different hash.
 */
function settingConfigEntity(key: string, value: unknown): Record<string, unknown> {
  return { key, value: decodePreferenceValue(value) };
}

/**
 * Recursively strips non-serializable runtime values (functions such as
 * `widget.validationSchema`, symbols, and circular references) so `ConfigEntity`
 * payloads safely traverse SvelteKit `load()` (`devalue`), `JSON.stringify`,
 * and database JSON columns while preserving shared acyclic references.
 */
function toSerializableConfigValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "undefined") {
    return undefined;
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if (seen.has(value)) return undefined;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => {
          const clean = toSerializableConfigValue(item, seen);
          return clean === undefined ? null : clean;
        });
      }
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        const clean = toSerializableConfigValue(entry, seen);
        if (clean !== undefined) {
          out[key] = clean;
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
}

function toSerializableConfigEntity(entity: unknown): Record<string, unknown> {
  const cleaned = toSerializableConfigValue(entity);
  return cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

interface ConfigEntity {
  entity: Record<string, unknown>;
  hash: string;
  name: string;
  type: string;
  uuid: string;
}

export interface ConfigSyncStatus {
  changes: {
    new: ConfigEntity[];
    updated: ConfigEntity[];
    deleted: ConfigEntity[];
  };
  status: "in_sync" | "changes_detected";
  unmetRequirements: Array<{ key: string; value?: unknown }>;
}

/** Describes support status for a single config resource type. */
export interface ResourceTypeInfo {
  type: ConfigResourceType;
  label: string;
  supported: boolean;
  count?: number;
  note?: string;
}

export type PromotionSafetyMode = "merge" | "add" | "mirror" | "replace";

export interface ConfigExportSnapshot {
  dirName: string;
  dirPath: string;
  createdAt: string;
  adapter: string;
  tenantId: string;
  resources: Record<string, number>;
  totalResources: number;
}

/** Manifest written into every config sync export directory. */
export interface ConfigManifest {
  schemaVersion: number;
  operationType: "config-promotion";
  cmsVersion: string;
  adapter: string;
  tenantId: string;
  createdAt: string;
  resources: Record<string, number>;
}

/**
 * A `{ success: false }` adapter result is a rejected write, not a completed one.
 *
 * `upsertEntity` / `deleteEntity` used to ignore the result and swallow every
 * throw, so `performImport` resolved after the adapter had refused every row and
 * `POST /api/config/apply` answered `{ success: true }`.
 */
function assertWriteApplied(item: ConfigEntity, result: unknown): void {
  if (
    result &&
    typeof result === "object" &&
    "success" in result &&
    (result as { success: unknown }).success === false
  ) {
    const message = (result as { message?: unknown }).message;
    throw new Error(
      typeof message === "string" && message
        ? message
        : `${item.type} "${item.name}" was not written`,
    );
  }
}

/** Independent config reads fan out with a small cap to avoid a DB/filesystem stampede. */
const CONFIG_READ_CONCURRENCY = 4;

/** Run `worker` over `items` with at most `limit` in flight, preserving input order. */
async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Merges per-type config state maps in a fixed declaration order.
 *
 * Every resource type shares one `uuid` keyspace, so a cross-type id collision is
 * resolved by this order — never by whichever parallel read happened to settle
 * first. The order matches the previous sequential insertion order, so
 * `compareStates` output and export grouping stay stable.
 */
function mergeConfigStates(...states: Array<Map<string, ConfigEntity>>): Map<string, ConfigEntity> {
  const merged = new Map<string, ConfigEntity>();
  for (const state of states) {
    for (const [uuid, entity] of state) merged.set(uuid, entity);
  }
  return merged;
}

/**
 * Configuration Synchronization Service
 */
export class ConfigService {
  constructor() {}

  /** Returns current sync status between filesystem and database. */
  public async getStatus(tenantId?: string): Promise<ConfigSyncStatus> {
    logger.debug(`Fetching configuration sync status for tenant: ${tenantId || "global"}...`);
    const [source, active] = await Promise.all([
      this.getSourceState(tenantId),
      this.getActiveState(tenantId),
    ]);

    const changes = this.compareStates(source, active);
    const unmetRequirements = await this.checkForUnmetRequirements(source, tenantId);

    return {
      status:
        changes.new.length > 0 || changes.updated.length > 0 || changes.deleted.length > 0
          ? "changes_detected"
          : "in_sync",
      changes,
      unmetRequirements,
    };
  }

  // -----------------------------------------------------------------------
  // Export
  // -----------------------------------------------------------------------

  /**
   * Exports all configuration entities from DB to a timestamped folder
   * organized by resource type with a manifest.
   */
  public async performExport({
    uuids,
    tenantId,
  }: {
    uuids?: string[];
    tenantId?: string;
  } = {}): Promise<{ dirPath: string }> {
    logger.debug(`Exporting configuration for tenant: ${tenantId || "global"}...`);
    // Export root: explicit SVELTY_CONFIG_SYNC_DIR → benchmark sandbox → the
    // live `config/sync`. Benchmarks must never mint export folders in the
    // developer's project (~40 per `config-promotion` run before this).
    const exportDir = path.resolve(
      resolveConfigSyncRoot(),
      `export_${tenantId || "global"}_${Date.now()}`,
    );
    assertLiveDataWriteAllowed(exportDir);
    await fs.mkdir(exportDir, { recursive: true });

    // Fetch active state for all resource types
    const activeState = await this.getActiveState(tenantId);

    const allEntities = Array.from(activeState.values());

    // Group entities by type
    const grouped: Record<string, ConfigEntity[]> = {};
    for (const entity of allEntities) {
      // Apply optional UUID filter
      if (uuids?.length && !uuids.includes(entity.uuid)) continue;
      const t = entity.type;
      if (!grouped[t]) grouped[t] = [];
      grouped[t].push(entity);
    }

    // Create subdirectories and write JSON per type
    const exportPromises: Promise<void>[] = [];
    const resourceCounts: Record<string, number> = {};

    for (const [resType, entities] of Object.entries(grouped)) {
      const dirPath = path.join(exportDir, `${resType}s`);
      exportPromises.push(
        fs.mkdir(dirPath, { recursive: true }).then(async () => {
          const filePath = path.join(dirPath, `${resType}s.json`);
          const data = entities.map((e) => e.entity);
          await fs.writeFile(filePath, JSON.stringify(data, null, 2));
        }),
      );
      resourceCounts[`${resType}s`] = entities.length;
    }

    // Write manifest.json
    const manifest: ConfigManifest = {
      schemaVersion: 1,
      operationType: "config-promotion",
      cmsVersion: "0.0.7",
      adapter: dbAdapter?.type ?? "unknown",
      tenantId: tenantId || "global",
      createdAt: nowISODateString(),
      resources: resourceCounts,
    };
    exportPromises.push(
      fs.writeFile(path.join(exportDir, "manifest.json"), JSON.stringify(manifest, null, 2)),
    );

    await Promise.all(exportPromises);

    logger.debug(`Configuration exported to ${exportDir}`);

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      eventBus.emit("config.exported", {
        tenantId: tenantId || "global",
        data: { resourceCounts, dirPath: exportDir },
      });
    } catch {
      /* event emission is best-effort */
    }

    return { dirPath: exportDir };
  }

  /** Lists saved configuration export snapshots for a tenant, newest first. */
  public async listExports(tenantId?: string): Promise<ConfigExportSnapshot[]> {
    const syncRoot = resolveConfigSyncRoot();
    const prefix = `export_${tenantId || "global"}_`;
    let entries: string[] = [];
    try {
      entries = await fs.readdir(syncRoot);
    } catch {
      return [];
    }

    const snapshots = (
      await runWithConcurrency(
        entries.filter((entry) => entry.startsWith(prefix)),
        CONFIG_READ_CONCURRENCY,
        async (entry): Promise<ConfigExportSnapshot | null> => {
          const dirPath = path.join(syncRoot, entry);
          try {
            const raw = await fs.readFile(path.join(dirPath, "manifest.json"), "utf8");
            const manifest = JSON.parse(raw) as Partial<ConfigManifest>;
            const resources =
              manifest.resources && typeof manifest.resources === "object"
                ? manifest.resources
                : {};
            const totalResources = Object.values(resources).reduce(
              (sum, count) => sum + (typeof count === "number" ? count : 0),
              0,
            );
            return {
              dirName: entry,
              dirPath,
              createdAt: String(manifest.createdAt ?? ""),
              adapter: String(manifest.adapter ?? "unknown"),
              tenantId: String(manifest.tenantId ?? (tenantId || "global")),
              resources,
              totalResources,
            };
          } catch {
            // Ignore directories without a readable manifest.json
            return null;
          }
        },
      )
    ).filter((snapshot): snapshot is ConfigExportSnapshot => snapshot !== null);

    return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  // -----------------------------------------------------------------------
  // Resource Type Registry (public)
  // -----------------------------------------------------------------------

  /**
   * Returns the list of supported config resource types with their
   * availability status based on the current adapter capabilities.
   */
  public async getResourceTypes(): Promise<ResourceTypeInfo[]> {
    const adapter = dbAdapter;

    return runWithConcurrency(
      CONFIG_RESOURCE_TYPES,
      CONFIG_READ_CONCURRENCY,
      async (type): Promise<ResourceTypeInfo> => {
        let supported = false;
        let count: number | undefined;
        let note: string | undefined;

        try {
          switch (type) {
            case "collection":
              supported = !!adapter;
              if (adapter) {
                const r = await adapter.crud.count("collections", {});
                count = r.success ? r.data : 0;
              }
              break;

            case "role":
              supported = !!adapter?.auth;
              if (adapter?.auth) {
                const roles = await adapter.auth.getAllRoles();
                count = roles.length;
              }
              break;

            case "permission":
              supported = !!adapter?.auth;
              if (adapter?.auth) {
                const roles = await adapter.auth.getAllRoles();
                const permSet = new Set<string>();
                for (const r of roles) {
                  if (Array.isArray(r.permissions)) {
                    for (const p of r.permissions) permSet.add(p);
                  }
                }
                count = permSet.size;
              }
              break;

            case "setting":
              supported = !!adapter?.system?.preferences;
              if (adapter) {
                try {
                  const r = await adapter.crud.count("system_settings", {
                    category: "public",
                  } as any);
                  count = r.success ? r.data : 0;
                } catch {
                  // Fallback: count via preferences adapter
                  const r = await adapter.system.preferences.getByCategory("public", {
                    scope: "system",
                  });
                  count = r.success && r.data ? Object.keys(r.data).length : 0;
                }
              }
              break;

            case "widget":
              supported = !!adapter?.system?.widgets;
              if (adapter?.system?.widgets) {
                const r = await adapter.system.widgets.findAll();
                count = r.success && Array.isArray(r.data) ? r.data.length : 0;
              }
              break;

            case "theme":
              supported = !!adapter?.system?.themes;
              if (adapter?.system?.themes) {
                const themes = await adapter.system.themes.getAllThemes();
                count = themes.length;
              }
              break;

            case "webhook":
              try {
                const r = await adapter.crud.count("webhooks", {});
                supported = r.success;
                count = r.success ? r.data : 0;
              } catch {
                supported = false;
                note = "Webhook storage not yet provisioned";
              }
              break;

            case "automation":
            case "workflow":
              try {
                const r = await adapter.crud.count("automations", {});
                supported = r.success;
                count = r.success ? r.data : 0;
              } catch {
                supported = false;
                note = "Automation storage not yet provisioned";
              }
              break;
          }
        } catch (err) {
          note = `Error probing: ${(err as Error).message}`;
        }

        return {
          type,
          label: type.charAt(0).toUpperCase() + type.slice(1),
          supported,
          ...(count !== undefined && { count }),
          ...(note && { note }),
        };
      },
    );
  }

  // -----------------------------------------------------------------------
  // Import
  // -----------------------------------------------------------------------

  /** Imports configuration entities from filesystem into the database, respecting safety mode. */
  public async performImport(
    options: {
      tenantId?: string;
      mode?: PromotionSafetyMode;
      changes?: {
        new: ConfigEntity[];
        updated: ConfigEntity[];
        deleted: ConfigEntity[];
      };
    } = {},
  ) {
    const { tenantId } = options;
    // Direct callers passing explicit pre-filtered changes without mode apply all of them;
    // API promotion plans always pass `mode` explicitly and default to safe "merge".
    const mode: PromotionSafetyMode = options.mode ?? (options.changes ? "mirror" : "merge");
    logger.debug(
      `Performing configuration import for tenant: ${tenantId || "global"} (mode: ${mode})...`,
    );
    let changes = options.changes;

    if (!changes) {
      const status = await this.getStatus(tenantId);
      changes = status.changes;
    }

    if (!dbAdapter) {
      throw new Error("Database adapter not available.");
    }

    // Enforce Promotion Safety Mode:
    // - add: only insert missing entities (never overwrite or delete)
    // - merge: insert new + update modified entities (never delete)
    // - mirror / replace: full reconcile including deletes
    const toUpsert = mode === "add" ? [...changes.new] : [...changes.new, ...changes.updated];
    const toDelete =
      mode === "mirror" || mode === "replace" ? [...changes.deleted] : ([] as ConfigEntity[]);

    const failures: Array<{
      action: "import" | "delete";
      type: string;
      name: string;
      error: string;
    }> = [];
    const recordFailure = (action: "import" | "delete", item: ConfigEntity, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Failed to ${action} ${item.type} "${item.name}":`, err);
      failures.push({ action, type: item.type, name: item.name, error: message });
    };

    for (const item of toUpsert) {
      try {
        await this.upsertEntity(item, tenantId);
      } catch (err) {
        recordFailure("import", item, err);
      }
    }

    // 2. Handle Deleted Entities (mirror / replace modes only)
    for (const item of toDelete) {
      try {
        await this.deleteEntity(item, tenantId);
      } catch (err) {
        recordFailure("delete", item, err);
      }
    }

    // 3. Role mutations here bypass AuthNamespace.updateRoles — the only path that
    //    normally invalidates the roles/permission caches. Without this, imported or
    //    deleted roles leave hasPermissionWithRoles serving stale results for up to
    //    the roles-cache TTL (1h), surfacing as incorrect permission-denied errors.
    const touchedRoles = [...toUpsert, ...toDelete].some((item) => item.type === "role");
    if (touchedRoles) {
      try {
        const [{ invalidateRolesCache }, { clearTurboAuthCache }] = await Promise.all([
          import("@src/hooks/handle-authorization"),
          loadHandleTurboGetModule(),
        ]);
        await invalidateRolesCache(tenantId);
        invalidatePermissionCache();
        // Turbo auth contexts cache per-session roles/bitsets — a role import can
        // affect any user, so drop all sessions to force fresh permission resolution.
        clearTurboAuthCache();
      } catch (err) {
        logger.warn(
          `Role cache invalidation after config import failed: ${(err as Error).message}`,
        );
      }
    }

    // A partial write may have touched roles, so the caches are invalidated either
    // way; the request still fails below — "applied" must mean every write landed.

    if (failures.length > 0) {
      const attempted = toUpsert.length + toDelete.length;
      const detail = failures
        .slice(0, 5)
        .map((f) => `${f.action} ${f.type} "${f.name}" (${f.error})`)
        .join("; ");
      logger.error(
        `[ConfigService] Import completed with ${failures.length} failed write(s) of ${attempted}`,
        { failures },
      );
      raise(
        500,
        `Configuration import failed for ${failures.length} of ${attempted} entr${attempted === 1 ? "y" : "ies"}: ${detail}`,
        "CONFIG_IMPORT_FAILED",
        { failures },
      );
    }

    logger.debug("Configuration import completed.");

    // Emit webhook event (best-effort, non-blocking)
    try {
      const { eventBus } = await loadEventBusModule();
      const resourceCounts = changes
        ? {
            new: changes.new.length,
            updated: mode === "add" ? 0 : changes.updated.length,
            deleted: toDelete.length,
          }
        : {};
      eventBus.emit("config.applied", {
        tenantId: tenantId || "global",
        data: { resourceCounts },
      });
    } catch {
      /* event emission is best-effort */
    }
  }

  /** Upserts a single entity into the database based on its resource type. */
  private async upsertEntity(item: ConfigEntity, tenantId?: string | null) {
    const adapter = dbAdapter!;
    try {
      switch (item.type) {
        case "collection": {
          // Collection schemas are stored as content_nodes with nodeType="collection"
          // and the schema definition in the collectionDef JSON column.
          const now = nowISODateString();
          const schema = item.entity as Record<string, unknown>;
          const result = await adapter.crud.upsert(
            "content_nodes",
            {
              _id: item.uuid,
              nodeType: "collection",
              ...(tenantId && { tenantId }),
            } as Record<string, unknown>,
            {
              _id: item.uuid,
              path: getSchemaPath({ ...(schema as any), name: item.name, _id: item.uuid }),
              name: item.name,
              icon: (schema.icon as string) || "bi:file",
              nodeType: "collection",
              collectionDef: schema,
              tenantId: tenantId || null,
              createdAt: now,
              updatedAt: now,
            } as any,
            { tenantId: tenantId as DatabaseId | null },
          );
          assertWriteApplied(item, result);
          logger.debug(`Imported collection: ${item.name}`);
          break;
        }

        case "role": {
          if (adapter.auth) {
            const role = item.entity as unknown as Role;
            // Check if role already exists by name
            const existingRoles = await adapter.auth.getAllRoles();
            const existing = existingRoles.find(
              (r) => r.name === role.name || String(r._id) === item.uuid,
            );
            if (existing) {
              const result = await adapter.auth.updateRole(existing._id, role as any, {
                tenantId: tenantId as DatabaseId,
              });
              assertWriteApplied(item, result);
              logger.debug(`Updated role: ${item.name}`);
            } else {
              const result = await adapter.auth.createRole(role, {
                tenantId: tenantId as DatabaseId,
              });
              assertWriteApplied(item, result);
              logger.debug(`Imported role: ${item.name}`);
            }
          }
          break;
        }

        case "permission": {
          // Permissions are managed via role upserts; handled in "role" case.
          break;
        }

        case "setting": {
          if (adapter.system?.preferences) {
            const e = item.entity as Record<string, unknown>;
            const result = await adapter.system.preferences.set(e.key as string, e.value, {
              scope: "system",
              tenantId: (tenantId as DatabaseId | null) ?? null,
            });
            assertWriteApplied(item, result);
            logger.debug(`Imported setting: ${item.name}`);
          }
          break;
        }

        case "widget": {
          if (adapter.system?.widgets) {
            const w = item.entity as Record<string, unknown>;
            const result = w.isActive
              ? await adapter.system.widgets.activate(item.uuid as DatabaseId)
              : await adapter.system.widgets.deactivate(item.uuid as DatabaseId);
            assertWriteApplied(item, result);
            logger.debug(`Imported widget state: ${item.name}`);
          }
          break;
        }

        case "theme": {
          if (adapter.system?.themes) {
            const themeData = item.entity as unknown as Theme;
            const themes = await adapter.system.themes.getAllThemes();
            const existing = themes.find(
              (t) => t.name === themeData.name || String(t._id) === item.uuid,
            );
            const written = existing
              ? await adapter.system.themes.update(existing._id, themeData as any)
              : await adapter.system.themes.ensure(themeData as any, {
                  tenantId: tenantId as DatabaseId,
                });
            assertWriteApplied(item, written);
            if (themeData.isActive) {
              assertWriteApplied(item, await adapter.system.themes.setDefault(themeData._id));
            }
            logger.debug(`Imported theme: ${item.name}`);
          }
          break;
        }

        case "webhook": {
          const result = await adapter.crud.upsert(
            "webhooks",
            { name: item.name, ...(tenantId && { tenantId }) } as Record<string, unknown>,
            { ...item.entity, ...(tenantId && { tenantId }) } as any,
            { tenantId: tenantId as DatabaseId | null },
          );
          assertWriteApplied(item, result);
          logger.debug(`Imported webhook: ${item.name}`);
          break;
        }

        case "automation":
        case "workflow": {
          const result = await adapter.crud.upsert(
            "automations",
            { name: item.name, ...(tenantId && { tenantId }) } as Record<string, unknown>,
            { ...item.entity, ...(tenantId && { tenantId }) } as any,
            { tenantId: tenantId as DatabaseId | null },
          );
          assertWriteApplied(item, result);
          logger.debug(`Imported automation: ${item.name}`);
          break;
        }

        default:
          logger.warn(`Unknown resource type in import: ${item.type} (${item.name})`);
      }
    } catch (err) {
      logger.error(`Failed to import ${item.type} "${item.name}":`, err);
      throw err;
    }
  }

  /** Deletes a single entity from the database based on its resource type. */
  private async deleteEntity(item: ConfigEntity, tenantId?: string | null) {
    const adapter = dbAdapter!;
    try {
      switch (item.type) {
        case "collection": {
          const result = await adapter.crud.delete("content_nodes", item.uuid as DatabaseId, {
            tenantId: (tenantId as DatabaseId | null) ?? null,
          });
          assertWriteApplied(item, result);
          logger.debug(`Deleted collection node: ${item.name}`);
          break;
        }

        case "role": {
          if (adapter.auth) {
            const result = await adapter.auth.deleteRole(item.uuid as DatabaseId, {
              tenantId: tenantId as DatabaseId,
            });
            assertWriteApplied(item, result);
            logger.debug(`Deleted role: ${item.name}`);
          }
          break;
        }

        case "permission": {
          // Permissions are embedded in roles; removal handled by role updates.
          break;
        }

        case "setting": {
          if (adapter.system?.preferences) {
            const result = await adapter.system.preferences.delete(item.name, {
              scope: "system",
              tenantId: (tenantId as DatabaseId | null) ?? null,
            });
            assertWriteApplied(item, result);
            logger.debug(`Deleted setting: ${item.name}`);
          }
          break;
        }

        case "widget": {
          if (adapter.system?.widgets) {
            let result: unknown;
            try {
              result = await adapter.system.widgets.delete(item.uuid as DatabaseId);
            } catch {
              // Deactivation fallback
              result = await adapter.system.widgets.deactivate(item.uuid as DatabaseId);
            }
            assertWriteApplied(item, result);
            logger.debug(`Deleted widget: ${item.name}`);
          }
          break;
        }

        case "theme": {
          if (adapter.system?.themes) {
            assertWriteApplied(
              item,
              await adapter.system.themes.uninstall(item.uuid as DatabaseId),
            );
            logger.debug(`Deleted theme: ${item.name}`);
          }
          break;
        }

        case "webhook": {
          const result = await adapter.crud.delete("webhooks", item.uuid as DatabaseId, {
            tenantId: tenantId as DatabaseId | null,
          });
          assertWriteApplied(item, result);
          logger.debug(`Deleted webhook: ${item.name}`);
          break;
        }

        case "automation":
        case "workflow": {
          const result = await adapter.crud.delete("automations", item.uuid as DatabaseId, {
            tenantId: tenantId as DatabaseId | null,
          });
          assertWriteApplied(item, result);
          logger.debug(`Deleted automation: ${item.name}`);
          break;
        }

        default:
          logger.warn(`Unknown resource type in delete: ${item.type} (${item.name})`);
      }
    } catch (err) {
      logger.error(`Failed to delete ${item.type} "${item.name}":`, err);
      throw err;
    }
  }

  // -----------------------------------------------------------------------
  // Source State — filesystem / definition-side view
  // -----------------------------------------------------------------------

  private async getSourceState(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const { contentSystem } = await loadContentModule();
    await contentSystem.initialize(tenantId);

    // Every scanner fills its own map, so the eight reads run concurrently; the
    // fixed merge order below decides key collisions, not resolution order.
    const [collections, roles, permissions, settings, widgets, themes, webhooks, automations] =
      await Promise.all([
        this.scanCollections(tenantId),
        this.scanRoles(tenantId),
        this.scanPermissions(tenantId),
        this.scanSettings(tenantId),
        this.scanWidgets(tenantId),
        this.scanThemes(tenantId),
        this.scanWebhooks(tenantId),
        this.scanAutomations(tenantId),
      ]);

    return mergeConfigStates(
      collections,
      roles,
      permissions,
      settings,
      widgets,
      themes,
      webhooks,
      automations,
    );
  }

  // --- Per-type scanners (source) ----------------------------------------

  private async scanCollections(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    const { contentSystem } = await loadContentModule();
    const collections = await contentSystem.getCollections(tenantId);

    const tasks = collections.map(async (collection) => {
      if (!(collection._id && collection.name)) return null;
      const entity = toSerializableConfigEntity(collection);
      const hash = await syncHash(entity);
      return {
        uuid: String(collection._id),
        type: "collection",
        name: collection.name,
        hash,
        entity,
      };
    });

    const results = await Promise.all(tasks);
    for (const res of results) {
      if (res) state.set(res.uuid, res);
    }
    return state;
  }

  private async scanRoles(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.auth) return state;
    try {
      const roles: Role[] = await dbAdapter.auth.getAllRoles({ tenantId: tenantId as DatabaseId });
      // Each role hashes independently; resolve in parallel, then set in source order.
      const entries = await Promise.all(
        roles.map(async (role) => {
          const id = String(role._id);
          if (!id || !role.name) return null;
          const entity = role as unknown as Record<string, unknown>;
          const hash = await syncHash(entity);
          return { id, config: { uuid: id, type: "role", name: role.name, hash, entity } };
        }),
      );
      for (const entry of entries) {
        if (entry) state.set(entry.id, entry.config);
      }
    } catch (err) {
      logger.error("Failed to scan roles for config sync:", err);
    }
    return state;
  }

  private async scanPermissions(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.auth) return state;
    try {
      // Permissions are embedded in roles; collect unique permission entries.
      // Some adapters may expose a separate permissions table.
      const roles: Role[] = await dbAdapter.auth.getAllRoles({ tenantId: tenantId as DatabaseId });
      const seen = new Set<string>();
      for (const role of roles) {
        if (!Array.isArray(role.permissions)) continue;
        for (const permId of role.permissions) {
          if (!permId || seen.has(permId)) continue;
          seen.add(permId);
          const entity: Record<string, unknown> = { _id: permId, name: permId };
          const hash = await syncHash(entity);
          state.set(permId, {
            uuid: permId,
            type: "permission",
            name: permId,
            hash,
            entity,
          });
        }
      }
    } catch (err) {
      logger.error("Failed to scan permissions for config sync:", err);
    }
    return state;
  }

  private async scanSettings(_tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.preferences) return state;
    // Fall back gracefully if getByCategory is not implemented
    if (typeof (dbAdapter.system.preferences as any).getByCategory !== "function") return state;
    try {
      // Fetch public-category settings via the preference adapter.
      const result = await dbAdapter.system.preferences.getByCategory<unknown>("public", {
        scope: "system",
        tenantId: (_tenantId as DatabaseId | null) ?? null,
      });
      if (result.success && result.data) {
        for (const [key, value] of Object.entries(result.data)) {
          // Defense-in-depth: skip anything that looks secret
          if (isSecretKey(key)) continue;
          const entity = settingConfigEntity(key, value);
          const hash = await syncHash(entity);
          state.set(`setting:${key}`, {
            uuid: `setting:${key}`,
            type: "setting",
            name: key,
            hash,
            entity,
          });
        }
      }
    } catch (err) {
      logger.error("Failed to scan settings for config sync:", err);
    }
    return state;
  }

  private async scanWidgets(_tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.widgets) return state;
    try {
      const result = await dbAdapter.system.widgets.findAll();
      if (result.success && Array.isArray(result.data)) {
        const widgets = result.data as Widget[];
        // Each widget hashes independently; resolve in parallel, then set in source order.
        const entries = await Promise.all(
          widgets.map(async (widget) => {
            const id = String(widget._id);
            if (!id || !widget.name) return null;
            const entity = widget as unknown as Record<string, unknown>;
            const hash = await syncHash(entity);
            return { id, config: { uuid: id, type: "widget", name: widget.name, hash, entity } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to scan widgets for config sync:", err);
    }
    return state;
  }

  private async scanThemes(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.themes) return state;
    try {
      const themes: Theme[] = await dbAdapter.system.themes.getAllThemes({
        tenantId: tenantId as DatabaseId,
      });
      // Each theme hashes independently; resolve in parallel, then set in source order.
      const entries = await Promise.all(
        themes.map(async (theme) => {
          const id = String(theme._id);
          if (!id || !theme.name) return null;
          const entity = theme as unknown as Record<string, unknown>;
          const hash = await syncHash(entity);
          return { id, config: { uuid: id, type: "theme", name: theme.name, hash, entity } };
        }),
      );
      for (const entry of entries) {
        if (entry) state.set(entry.id, entry.config);
      }
    } catch (err) {
      logger.error("Failed to scan themes for config sync:", err);
    }
    return state;
  }

  private async scanWebhooks(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter) return state;
    try {
      const result = await dbAdapter.crud.findMany(
        "webhooks",
        {},
        {
          tenantId: (tenantId ?? null) as DatabaseId | null,
        },
      );
      if (result.success && Array.isArray(result.data)) {
        const items = result.data as unknown as Record<string, unknown>[];
        // Each record hashes independently; resolve in parallel, then set in source order.
        const entries = await Promise.all(
          items.map(async (item) => {
            const id = String(item._id ?? "");
            const name = String(item.name ?? id);
            if (!id) return null;
            const hash = await syncHash(item);
            return { id, config: { uuid: id, type: "webhook", name, hash, entity: item } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to scan webhooks for config sync:", err);
    }
    return state;
  }

  private async scanAutomations(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter) return state;
    try {
      const result = await dbAdapter.crud.findMany(
        "automations",
        {},
        {
          tenantId: (tenantId ?? null) as DatabaseId | null,
        },
      );
      if (result.success && Array.isArray(result.data)) {
        const items = result.data as unknown as Record<string, unknown>[];
        // Each record hashes independently; resolve in parallel, then set in source order.
        const entries = await Promise.all(
          items.map(async (item) => {
            const id = String(item._id ?? "");
            const name = String(item.name ?? id);
            if (!id) return null;
            const hash = await syncHash(item);
            return { id, config: { uuid: id, type: "automation", name, hash, entity: item } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to scan automations for config sync:", err);
    }
    return state;
  }

  // -----------------------------------------------------------------------
  // Active State — database-side view
  // -----------------------------------------------------------------------

  private async getActiveState(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    if (!dbAdapter) {
      throw new Error("Database adapter not available.");
    }

    // Every fetcher fills its own map, so the eight reads run concurrently; the
    // fixed merge order below decides key collisions, not resolution order.
    const [collections, roles, permissions, settings, widgets, themes, webhooks, automations] =
      await Promise.all([
        this.fetchCollectionsFromDb(tenantId),
        this.fetchRolesFromDb(tenantId),
        this.fetchPermissionsFromDb(tenantId),
        this.fetchSettingsFromDb(tenantId),
        this.fetchWidgetsFromDb(tenantId),
        this.fetchThemesFromDb(tenantId),
        this.fetchWebhooksFromDb(tenantId),
        this.fetchAutomationsFromDb(tenantId),
      ]);

    return mergeConfigStates(
      collections,
      roles,
      permissions,
      settings,
      widgets,
      themes,
      webhooks,
      automations,
    );
  }

  // --- Per-type fetchers (active) ----------------------------------------

  private async fetchCollectionsFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    try {
      // Collection schemas are stored as content_nodes with nodeType="collection"
      // and the schema definition in the collectionDef JSON column.
      const collectionsResult = await dbAdapter!.crud.findMany(
        "content_nodes",
        { nodeType: "collection" } as any,
        { tenantId: (tenantId ?? null) as DatabaseId | null },
      );

      if (collectionsResult.success && Array.isArray(collectionsResult.data)) {
        const tasks = (collectionsResult.data as unknown as Record<string, unknown>[]).map(
          async (node) => {
            let schema = (node as any).collectionDef;
            if (typeof schema === "string") {
              try {
                schema = JSON.parse(schema);
              } catch {
                /* ignore */
              }
            }
            if (!schema) return null;
            const id = String(schema._id || node._id || "");
            const name = String(schema.name || node.name || "");
            if (!(id && name)) return null;
            const hash = await syncHash(schema);
            return { uuid: id, type: "collection", name, hash, entity: schema };
          },
        );
        const results = await Promise.all(tasks);
        for (const res of results) {
          if (res) state.set(res.uuid, res);
        }
      }
    } catch (err) {
      logger.error("Failed to fetch collections from DB for config sync:", err);
    }
    return state;
  }

  private async fetchRolesFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.auth) return state;
    try {
      const roles: Role[] = await dbAdapter.auth.getAllRoles({ tenantId: tenantId as DatabaseId });
      // Each role hashes independently; resolve in parallel, then set in fetch order.
      const entries = await Promise.all(
        roles.map(async (role) => {
          const id = String(role._id);
          if (!id || !role.name) return null;
          const entity = role as unknown as Record<string, unknown>;
          const hash = await syncHash(entity);
          return { id, config: { uuid: id, type: "role", name: role.name, hash, entity } };
        }),
      );
      for (const entry of entries) {
        if (entry) state.set(entry.id, entry.config);
      }
    } catch (err) {
      logger.error("Failed to fetch roles from DB for config sync:", err);
    }
    return state;
  }

  private async fetchPermissionsFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.auth) return state;
    try {
      const roles: Role[] = await dbAdapter.auth.getAllRoles({ tenantId: tenantId as DatabaseId });
      const seen = new Set<string>();
      for (const role of roles) {
        if (!Array.isArray(role.permissions)) continue;
        for (const permId of role.permissions) {
          if (!permId || seen.has(permId)) continue;
          seen.add(permId);
          const entity: Record<string, unknown> = { _id: permId, name: permId };
          const hash = await syncHash(entity);
          state.set(permId, {
            uuid: permId,
            type: "permission",
            name: permId,
            hash,
            entity,
          });
        }
      }
    } catch (err) {
      logger.error("Failed to fetch permissions from DB for config sync:", err);
    }
    return state;
  }

  private async fetchSettingsFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.preferences) return state;
    try {
      // Use findMany on system_settings for full visibility across adapters
      const result = await dbAdapter.crud.findMany(
        "system_settings",
        {},
        {
          tenantId: (tenantId ?? null) as DatabaseId | null,
        },
      );
      if (result.success && Array.isArray(result.data)) {
        for (const setting of result.data as unknown as Record<string, unknown>[]) {
          const key = String(setting.key ?? "");
          // Skip private / secret settings
          if (String(setting.category ?? "") === "private") continue;
          if (String(setting.visibility ?? "") === "private") continue;
          if (isSecretKey(key)) continue;
          if (!key) continue;
          const entity = settingConfigEntity(key, setting.value);
          const hash = await syncHash(entity);
          state.set(`setting:${key}`, {
            uuid: `setting:${key}`,
            type: "setting",
            name: key,
            hash,
            entity,
          });
        }
      }
    } catch (err) {
      logger.error("Failed to fetch settings from DB for config sync:", err);
    }
    return state;
  }

  private async fetchWidgetsFromDb(_tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.widgets) return state;
    try {
      const result = await dbAdapter.system.widgets.findAll();
      if (result.success && Array.isArray(result.data)) {
        const widgets = result.data as Widget[];
        // Each widget hashes independently; resolve in parallel, then set in fetch order.
        const entries = await Promise.all(
          widgets.map(async (widget) => {
            const id = String(widget._id);
            if (!id || !widget.name) return null;
            const entity = widget as unknown as Record<string, unknown>;
            const hash = await syncHash(entity);
            return { id, config: { uuid: id, type: "widget", name: widget.name, hash, entity } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to fetch widgets from DB for config sync:", err);
    }
    return state;
  }

  private async fetchThemesFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter?.system?.themes) return state;
    try {
      const themes: Theme[] = await dbAdapter.system.themes.getAllThemes({
        tenantId: tenantId as DatabaseId,
      });
      // Each theme hashes independently; resolve in parallel, then set in fetch order.
      const entries = await Promise.all(
        themes.map(async (theme) => {
          const id = String(theme._id);
          if (!id || !theme.name) return null;
          const entity = theme as unknown as Record<string, unknown>;
          const hash = await syncHash(entity);
          return { id, config: { uuid: id, type: "theme", name: theme.name, hash, entity } };
        }),
      );
      for (const entry of entries) {
        if (entry) state.set(entry.id, entry.config);
      }
    } catch (err) {
      logger.error("Failed to fetch themes from DB for config sync:", err);
    }
    return state;
  }

  private async fetchWebhooksFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter) return state;
    try {
      const result = await dbAdapter.crud.findMany(
        "webhooks",
        {},
        {
          tenantId: (tenantId ?? null) as DatabaseId | null,
        },
      );
      if (result.success && Array.isArray(result.data)) {
        const items = result.data as unknown as Record<string, unknown>[];
        // Each record hashes independently; resolve in parallel, then set in fetch order.
        const entries = await Promise.all(
          items.map(async (item) => {
            const id = String(item._id ?? "");
            const name = String(item.name ?? id);
            if (!id) return null;
            const hash = await syncHash(item);
            return { id, config: { uuid: id, type: "webhook", name, hash, entity: item } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to fetch webhooks from DB for config sync:", err);
    }
    return state;
  }

  private async fetchAutomationsFromDb(tenantId?: string): Promise<Map<string, ConfigEntity>> {
    const state = new Map<string, ConfigEntity>();
    if (!dbAdapter) return state;
    try {
      const result = await dbAdapter.crud.findMany(
        "automations",
        {},
        {
          tenantId: (tenantId ?? null) as DatabaseId | null,
        },
      );
      if (result.success && Array.isArray(result.data)) {
        const items = result.data as unknown as Record<string, unknown>[];
        // Each record hashes independently; resolve in parallel, then set in fetch order.
        const entries = await Promise.all(
          items.map(async (item) => {
            const id = String(item._id ?? "");
            const name = String(item.name ?? id);
            if (!id) return null;
            const hash = await syncHash(item);
            return { id, config: { uuid: id, type: "automation", name, hash, entity: item } };
          }),
        );
        for (const entry of entries) {
          if (entry) state.set(entry.id, entry.config);
        }
      }
    } catch (err) {
      logger.error("Failed to fetch automations from DB for config sync:", err);
    }
    return state;
  }

  /** Compares filesystem and DB states → returns new, updated, deleted. */
  private compareStates(source: Map<string, ConfigEntity>, active: Map<string, ConfigEntity>) {
    const result = { new: [], updated: [], deleted: [] } as {
      new: ConfigEntity[];
      updated: ConfigEntity[];
      deleted: ConfigEntity[];
    };

    const serializeItem = (item: ConfigEntity): ConfigEntity => ({
      ...item,
      entity: toSerializableConfigEntity(item.entity),
    });

    for (const [uuid, s] of source.entries()) {
      const a = active.get(uuid);
      if (!a) {
        result.new.push(serializeItem(s));
      } else if (s.hash !== a.hash) {
        result.updated.push(serializeItem(s));
      }
    }
    for (const [uuid, a] of active.entries()) {
      if (!source.has(uuid)) {
        result.deleted.push(serializeItem(a));
      }
    }
    return result;
  }

  /** Checks for missing system settings required by config entities. */
  private async checkForUnmetRequirements(
    source: Map<string, ConfigEntity>,
    tenantId?: string,
  ): Promise<Array<{ key: string; value?: unknown }>> {
    const preferences = dbAdapter?.system.preferences;
    if (!preferences) {
      throw new Error("System preferences adapter unavailable.");
    }

    const requirements: Array<{ key: string; value?: unknown }> = [];
    for (const { entity } of source.values()) {
      if (!Array.isArray(entity._requiredSettings)) {
        continue;
      }
      requirements.push(...(entity._requiredSettings as Array<{ key: string; value?: unknown }>));
    }

    // Read-only lookups are independent; settle in source order so the first
    // failure still propagates and the deduped output order stays stable.
    const outcomes = await runWithConcurrency(
      requirements,
      CONFIG_READ_CONCURRENCY,
      async (req) => {
        try {
          // ✨ ISOLATION: Pass tenantId explicitly in options
          const result = await preferences.get(req.key, {
            scope: "system",
            tenantId: tenantId as DatabaseId,
          });
          return { ok: true as const, req, unmet: !(result.success && result.data) };
        } catch (error) {
          return { ok: false as const, error };
        }
      },
    );

    const unmet: Array<{ key: string; value?: unknown }> = [];
    for (const outcome of outcomes) {
      if (!outcome.ok) throw outcome.error;
      if (outcome.unmet) unmet.push(outcome.req);
    }

    // Deduplicate by key
    return [...new Map(unmet.map((i) => [i.key, i])).values()];
  }
}

export const configService = new ConfigService();
