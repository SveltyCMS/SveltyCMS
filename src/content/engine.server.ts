/**
 * @file src/content/engine.server.ts
 * @description
 * Unified content engine: scanner, reconciliation, cache invalidation, watcher, and CRUD.
 *
 * ### Features:
 * - Mtime-tree filesystem scanner with L2 schema cache
 * - FS ↔ DB navigation tree reconciliation
 * - Incremental hot-reload for dev watcher
 * - Schema-only fast path for benchmarks (still provisions physical columns)
 */

import { existsSync, watch, type FSWatcher } from "node:fs";
import fs, { mkdir, readdir, stat, unlink, utimes } from "node:fs/promises";
import path from "node:path";
import { logger } from "@utils/logger";
import { CacheCategory } from "@src/databases/cache/types";
import { dateToISODateString } from "@utils/date";
import { contentStore } from "@src/stores/content-registry.svelte";
import type { BaseEntity, ContentNode, Schema, DatabaseId } from "./types";
import type {
  IDBAdapter,
  QueryFilter,
  FindOptions,
  BaseQueryOptions,
  EntityCreate,
  EntityUpdate,
} from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { generateCategoryNodesFromPaths } from "./content-utils";
import { compareCollectionSchemas, getSchemaPath } from "./first-collection";
import { cacheService } from "@src/databases/cache/cache-service";
import {
  explicitOrder,
  getCollectionOrder,
  getStructureNodes,
  resolveCollectionOrder,
} from "@utils/collection-order.server";
import { eventBus, SystemEvents, type SystemEventPayloads } from "@utils/event-bus";
import { lazyModule } from "@utils/lazy-module";
import { generateSchemaHash, isSafeCollectionPath, loadSchema } from "./loader.server";
import { getCollectionsPath, getCompiledCollectionsPath } from "@utils/tenant.server";

/** Cached lazy handle to the DB module — one module-registry lookup instead of one per call. */
const loadDbModule = /* @__PURE__ */ lazyModule(() => import("@src/databases/db"));
const loadSchemaStoreModule = /* @__PURE__ */ lazyModule(
  () => import("@src/services/sdk/namespaces/collections/schema-store"),
);
const loadBenchmarkRuntimeModule = /* @__PURE__ */ lazyModule(
  () => import("@utils/benchmark-runtime"),
);
const loadBenchmarkSandboxModule = /* @__PURE__ */ lazyModule(
  () => import("@utils/benchmark-sandbox"),
);
const loadCompileModule = /* @__PURE__ */ lazyModule(
  () => import("@src/utils/compilation/compile"),
);

// ─── Cache helpers ───────────────────────────────────────────────────────────

export const SCHEMA_CACHE_TTL_S = 3600;
export const NAVIGATION_CACHE_TTL_S = 300;

export function schemaCacheTags(schema: Schema): string[] {
  const id = String(schema._id || schema.name || "unknown").toLowerCase();
  return ["schema", `schema:${id}`];
}

export async function setSchemaCacheEntry(
  cacheKey: string,
  value: Record<string, unknown>,
  schema: Schema,
  tenantId: string | null = null,
): Promise<void> {
  await cacheService.set(
    cacheKey,
    value,
    SCHEMA_CACHE_TTL_S,
    tenantId,
    CacheCategory.SCHEMA,
    schemaCacheTags(schema),
  );
}

export async function invalidateSchemaCache(tenantId: string | null = null): Promise<void> {
  // Clear the legacy cacheService `schema:` pattern keys (if any still exist).
  await cacheService.clearByPattern("schema:", tenantId);
  // 🔴 FIX 3 (invalidation gap): the REAL schema cache consumed by
  // `peekReadySchema()`/`resolveSchema()` is the LRU in schema-store.ts
  // (`_schemaCache`), NOT cacheService `schema:` keys. Previously a schema edit
  // cleared the (dead) cacheService keys but never touched `_schemaCache`, so
  // every schema change served staleness until LRU decay. Clear the actual
  // per-tenant schema store so the next read re-resolves from the content store.
  try {
    const { clearSchemaCache } = await loadSchemaStoreModule();
    clearSchemaCache();
  } catch {
    // schema-store not loadable in this context (e.g. tests) — non-fatal.
  }
}

export async function invalidateNavigationCache(tenantId: string | null = null): Promise<void> {
  await cacheService.clearByPattern("navigation:tree:", tenantId);
}

export async function notifyContentUpdate(
  tenantId?: string | null,
  options?: { invalidateSchema?: boolean; batchSize?: number },
): Promise<void> {
  const tid = tenantId ?? null;

  if (options?.invalidateSchema) {
    await invalidateSchemaCache(tid);
  }

  await invalidateNavigationCache(tid);

  const payload: SystemEventPayloads[SystemEvents.CONTENT_UPDATE] & {
    tenantId: string | null;
    batchSize?: number;
  } = {
    collection: "*",
    entryId: "*",
    action: "update",
    tenantId: tenantId ?? null,
    ...(options?.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
  };
  eventBus.broadcast(SystemEvents.CONTENT_UPDATE, payload);
}

/**
 * Validates a collection schema for required fields and uniqueness constraints.
 * Logs warnings for recoverable issues; returns false for hard validation failures.
 */
function validateSchemaFields(schema: Schema): boolean {
  if (!schema.name || typeof schema.name !== "string") {
    logger.error("Schema validation failed: missing or invalid 'name'");
    return false;
  }
  if (!Array.isArray(schema.fields)) {
    logger.error(`Schema validation failed: 'fields' must be an array (${schema.name})`);
    return false;
  }
  // Empty fields are legitimate drafts (builder saves field-less scaffolds and the
  // schema contract soft-approves them). Hard-rejecting here made the scanner
  // delete the compiled .js + touch the source in an endless recompile loop.
  if (schema.fields.length === 0) {
    logger.warn(`Schema "${schema.name}" has no fields — loaded as draft`);
  }

  // Check for duplicate db_fieldName values (silent data corruption risk)
  const fieldNames = new Set<string>();
  for (const field of schema.fields) {
    const fieldRec = field as { db_fieldName?: string; name?: string };
    const name = fieldRec.db_fieldName || fieldRec.name;
    if (!name) continue;
    if (fieldNames.has(name)) {
      logger.error(
        `Schema validation failed: duplicate field "${name}" in collection "${schema.name}"`,
      );
      return false;
    }
    fieldNames.add(name);
  }

  return true;
}

/**
 * Enriches a schema with deterministic ID and SEO-optimized paths based on its filesystem location.
 */
function enrichSchemaWithMetadata(
  schema: Schema,
  fullPath: string,
  collectionsDir: string,
): Schema {
  const relativePath = path.relative(collectionsDir, fullPath);
  const relativeDir = path.dirname(relativePath);

  const autoId = relativePath
    .replace(/\.(js|ts)$/, "")
    .replace(/[\\/]/g, "_")
    .toLowerCase();
  schema._id ||= autoId;

  const pathSuffix = (schema.slug || schema.name || schema._id).toLowerCase();

  if (relativeDir !== ".") {
    const webRelativeDir = relativeDir.replace(/[\\/]/g, "/").toLowerCase();
    schema.path ||= `/collection/${webRelativeDir}/${pathSuffix}`;
  } else {
    schema.path ||= `/collection/${pathSuffix}`;
  }

  return schema;
}

/**
 * 🚀 Ensures all physical database models (tables/collections) exist.
 */
async function ensurePhysicalModels(schemas: Schema[], dbAdapter: IDBAdapter) {
  // Physical-model DDL is a system operation (the tables are global, not
  // tenant-scoped) and reconcile runs outside any request — there is no bound
  // tenant to inject. Carry a branded system scope so MULTI_TENANT does not
  // fail closed on every createModel ("Security Violation … without tenant");
  // application paths must still pass a real tenantId.
  const systemScope = withSystemScope("bootstrap");
  // Check if bulk exists
  const collAdapter = dbAdapter.collection as IDBAdapter["collection"] & {
    createModelsBulk?: (
      schemas: Schema[],
      scope?: ReturnType<typeof withSystemScope>,
    ) => Promise<unknown>;
  };
  if (collAdapter.createModelsBulk) {
    await collAdapter.createModelsBulk(schemas, systemScope);
  } else {
    for (const schema of schemas) {
      try {
        await dbAdapter.collection.createModel(schema, undefined, systemScope);
      } catch (err) {
        logger.error(`[RECONCILE] Failed to create physical model for ${schema._id}: ${err}`);
      }
    }
  }
}

// Internal State
const _mtimeTree = new Map<string, number>();
const _schemaCache = new Map<string, Schema>();
/** Track changed files for incremental reconciliation */
const _changedFiles = new Set<string>();

/**
 * Flags the content system that a file has changed.
 */
export function markFileDirty(filePath?: string | null) {
  _scanPromises.clear();
  if (filePath) {
    _mtimeTree.delete(filePath);
    _schemaCache.delete(filePath);
    _changedFiles.add(filePath);
  }
}

/** Returns and clears tracked changed files for incremental reconciliation. */
export function flushChangedFiles(): string[] {
  const files = Array.from(_changedFiles);
  _changedFiles.clear();
  return files;
}

const _scanPromises = new Map<string, Promise<Schema[]>>();

/**
 * Invalidate the compiled-collections scan cache so the next call
 * to scanCompiledCollections re-reads from disk.
 */
export function invalidateScanCache(targetDir?: string): void {
  if (targetDir) {
    _scanPromises.delete(targetDir);
  } else {
    _scanPromises.clear();
  }
}

/**
 * Debug log throttle for transient loader deferrals (dev runner restarting).
 * One line per path per minute beats seven warnings per second, and keeping the
 * compiled artifact intact stops the delete → touch source → recompile loop.
 */
const TRANSIENT_DEFERRAL_LOG_INTERVAL_MS = 60_000;
const _transientDeferralLoggedAt = new Map<string, number>();

function noteTransientDeferral(fullPath: string): void {
  const now = Date.now();
  const last = _transientDeferralLoggedAt.get(fullPath);
  if (last !== undefined && now - last < TRANSIENT_DEFERRAL_LOG_INTERVAL_MS) return;
  _transientDeferralLoggedAt.set(fullPath, now);
  logger.debug("[Scanner] Deferring compiled schema — dev module runner restarting", {
    path: fullPath,
  });
}

/**
 * Scans the .compiledCollections directory for compiled schema files.
 */
export async function scanCompiledCollections(targetDir?: string): Promise<Schema[]> {
  const collectionsDir = targetDir || getCompiledCollectionsPath();

  let promise = _scanPromises.get(collectionsDir);
  if (promise) return promise;

  promise = (async () => {
    if (!existsSync(collectionsDir)) {
      await mkdir(collectionsDir, { recursive: true });
    }
    const fileList: { fullPath: string; mtime: number }[] = [];

    // Safely load dev/benchmark utilities — a stripped production artifact
    // must not crash the content engine; fall back to including all files.
    let skipBenchmarks = false;
    let isBenchmarkArtifact = (_name: string) => false;
    try {
      const benchmarkRuntime = await loadBenchmarkRuntimeModule();
      skipBenchmarks = !benchmarkRuntime.isBenchmarkRuntime();
      isBenchmarkArtifact = benchmarkRuntime.isBenchmarkArtifact;
    } catch (error) {
      logger.debug("[engine.server] suppressed error", error);
    } // module unavailable (stripped/embedded build) — scan everything

    async function walk(dir: string) {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        if (process.env.BENCHMARK_DEBUG === "true") {
          logger.debug(`[Scanner] readdir ${dir} found ${entries.length} entries`);
        }
        await Promise.all(
          entries.map(async (entry) => {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) return;
            if (!entry.isFile() || !entry.name.endsWith(".js")) return;
            // Security guard: reject path traversal or suspicious entry names
            if (
              entry.name.includes("..") ||
              entry.name.includes("/") ||
              entry.name.includes("\\")
            ) {
              logger.warn(`[Scanner] Skipping suspicious file: ${entry.name}`);
              return;
            }
            // Defense-in-depth: resolve + prefix check guards against symlink
            // escapes and filesystem edge cases string-based checks may miss.
            if (!path.resolve(fullPath).startsWith(path.resolve(dir) + path.sep)) {
              logger.warn(`[Scanner] Skipping out-of-bound file: ${fullPath}`);
              return;
            }
            if (skipBenchmarks && isBenchmarkArtifact(entry.name)) return;
            try {
              const stats = await stat(fullPath);
              fileList.push({ fullPath, mtime: stats.mtimeMs });
            } catch (err) {
              // The compiler rewrites pages.js between readdir and stat. A single
              // vanished entry must not abort the walk (it did: "Walk failed"
              // ENOENT storms during HMR), so only rethrow real IO failures.
              if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
              throw err;
            }
          }),
        );
      } catch (_err) {
        logger.error("[Scanner] Walk failed", { path: dir, error: _err });
      }
    }

    try {
      await walk(collectionsDir);
      const scanList = fileList.filter(
        (f) => _mtimeTree.get(f.fullPath) !== f.mtime || !_schemaCache.has(f.fullPath),
      );

      if (process.env.BENCHMARK_DEBUG === "true") {
        logger.debug(`[Scanner] Total files found: ${fileList.length}`);
        logger.debug(`[Scanner] Files needing scan: ${scanList.length}`);
      }

      if (scanList.length === 0) {
        return fileList
          .map((f) => _schemaCache.get(f.fullPath))
          .filter((s): s is Schema => s !== undefined);
      }

      const cacheKeys = scanList.map((f) => `schema:${f.fullPath}`);
      const cachedEntries = await cacheService.getMany<{
        mtime: number;
        hash: string;
        schema: Schema;
      }>(cacheKeys, null);

      await Promise.all(
        scanList.map(async (file, idx) => {
          const cached = cachedEntries[idx];
          const cacheKey = cacheKeys[idx];

          if (cached && cached.mtime === file.mtime) {
            _schemaCache.set(file.fullPath, cached.schema);
            _mtimeTree.set(file.fullPath, file.mtime);
            _transientDeferralLoggedAt.delete(file.fullPath);
            return;
          }

          if (!isSafeCollectionPath(file.fullPath)) {
            logger.error("[Scanner] Blocked unsafe schema path", {
              path: file.fullPath,
            });
            return;
          }

          const moduleData = await loadSchema(file.fullPath, file.mtime);
          const schema = moduleData?.schema;

          if (!schema) {
            // Transient: the dev module runner was mid-restart. The artifact is
            // valid — deleting it and touching the source caused a recompile
            // loop (7 warnings/s) until the runner came back.
            if (moduleData?.transient) {
              noteTransientDeferral(file.fullPath);
              return;
            }

            // Compiled file is broken — delete it and touch source to trigger recompilation
            logger.warn("[Scanner] Broken compiled schema, triggering recompilation", {
              path: file.fullPath,
            });
            _schemaCache.delete(file.fullPath);
            _mtimeTree.delete(file.fullPath);
            await unlink(file.fullPath).catch(() => {});
            // Touch the source .ts file to trigger Vite HMR recompilation
            const relBrokenJs = path.relative(collectionsDir, file.fullPath);
            const tsPath = path.join(getCollectionsPath(), relBrokenJs.replace(/\.js$/, ".ts"));
            try {
              const now = new Date();
              await utimes(tsPath, now, now);
            } catch {
              /* source may not exist */
            }
            return;
          }

          // Always enrich before cache checks — ensures path is set regardless of hit/miss
          enrichSchemaWithMetadata(schema, file.fullPath, collectionsDir);

          // Validate schema structure before caching
          if (!validateSchemaFields(schema)) {
            logger.error("[Scanner] Skipping invalid schema, triggering recompilation", {
              path: file.fullPath,
              name: schema.name,
            });
            _schemaCache.delete(file.fullPath);
            _mtimeTree.delete(file.fullPath);
            await unlink(file.fullPath).catch(() => {});
            const relInvalidJs = path.relative(collectionsDir, file.fullPath);
            const tsPath = path.join(getCollectionsPath(), relInvalidJs.replace(/\.js$/, ".ts"));
            try {
              const now = new Date();
              await utimes(tsPath, now, now);
            } catch {
              /* source may not exist */
            }
            return;
          }

          const hash = generateSchemaHash(schema);
          if (cached && cached.hash === hash) {
            await setSchemaCacheEntry(cacheKey, { ...cached, mtime: file.mtime }, schema);
            _schemaCache.set(file.fullPath, schema);
          } else {
            await setSchemaCacheEntry(cacheKey, { mtime: file.mtime, hash, schema }, schema);
            _schemaCache.set(file.fullPath, schema);
          }
          _mtimeTree.set(file.fullPath, file.mtime);
          _transientDeferralLoggedAt.delete(file.fullPath);
        }),
      );

      const currentPaths = new Set(fileList.map((f) => f.fullPath));
      // Only delete orphaned files at the EXACT scanned level. Nested dirs are
      // tenant-scoped compiled roots (.compiledCollections/<tenantId>) — a
      // prefix match on the scan root would evict other tenants' cache entries.
      for (const cachedPath of _schemaCache.keys()) {
        if (path.dirname(cachedPath) === collectionsDir && !currentPaths.has(cachedPath)) {
          _schemaCache.delete(cachedPath);
          _mtimeTree.delete(cachedPath);
        }
      }
    } finally {
      _scanPromises.delete(collectionsDir);
    }
    const schemas = fileList
      .map((f) => _schemaCache.get(f.fullPath))
      .filter((s): s is Schema => s !== undefined);
    return schemas.sort(compareCollectionSchemas);
  })();

  _scanPromises.set(collectionsDir, promise);
  return promise;
}

/**
 * `listSchemas`'s last-resort stub for a table with no collection definition
 * (see `databases/core/collection-module.ts`). Runtime-only marker — underscore
 * keys never reach a persisted collection literal.
 */
function isPhysicalTableFallback(schema: Schema): boolean {
  return (schema as Schema & { _physicalTableFallback?: boolean })._physicalTableFallback === true;
}

/**
 * 🚀 Fast-path for benchmarks.
 */
export async function refreshCollectionsCache(tenantId?: string | null, db?: IDBAdapter) {
  markFileDirty();
  const targetDir = getCompiledCollectionsPath(tenantId);
  const fileSchemas = await scanCompiledCollections(targetDir);
  let dbSchemas: Schema[] = [];

  if (db?.collection?.listSchemas) {
    try {
      // System scope: `content_nodes` is a core table, and under MULTI_TENANT the
      // CRUD guard failures closed for an unscoped read, so the boot/sync path
      // silently fell through to `listSchemas`'s physical-table fallback (widget
      // `Input`, no relation metadata) — wiping Relation fields from GraphQL.
      const res = await db.collection.listSchemas(
        tenantId as DatabaseId,
        withSystemScope("bootstrap"),
      );
      if (res.success && res.data) {
        dbSchemas = res.data;
      }
    } catch (err) {
      logger.error("[RECONCILE] Failed to list schemas from DB:", err);
    }
  }

  // Merge schemas (file-based takes precedence, but DB-only ones are kept)
  const schemaMap = new Map<string, Schema>();

  // Bootstrap: if no file schemas exist but DB has schemas, regenerate .ts source files
  if (fileSchemas.length === 0 && dbSchemas.length > 0) {
    await bootstrapCollectionFilesFromDb(dbSchemas, tenantId);
    // Re-scan to pick up the newly generated files
    markFileDirty();
    const regenerated = await scanCompiledCollections(targetDir);
    for (const s of regenerated) {
      if (s._id) schemaMap.set(s._id.toLowerCase(), s);
    }
  }

  // 🚀 Standardize mapping keys to lowercase, but PRESERVE original schema ID casing
  // to avoid breaking case-sensitive consumers like GraphQL.
  for (const s of dbSchemas) {
    if (!s._id) continue;
    const key = s._id.toLowerCase();
    const existing = schemaMap.get(key);
    // A physical-table stub must never displace a definition-backed schema that
    // describes the same collection (the stub used to win by insertion order).
    if (existing && !isPhysicalTableFallback(existing) && isPhysicalTableFallback(s)) continue;
    schemaMap.set(key, s);
  }

  for (const s of fileSchemas) {
    if (s._id) {
      // 🛡️ DEFINITION WINS: a file schema is always definition-backed. It replaces
      // a table stub unconditionally, and replaces a DB definition only when it
      // carries more fields. A field-count TIE used to leave the `name`-only stub
      // in the map — the sidebar then showed a bare lower-case table name with no
      // icon after saving a collection.
      const key = s._id.toLowerCase();
      const existing = schemaMap.get(key);
      if (
        !existing ||
        isPhysicalTableFallback(existing) ||
        (existing.fields?.length ?? 0) < (s.fields?.length ?? 0)
      ) {
        schemaMap.set(key, s);
      }
    }
  }

  const finalSchemas = Array.from(schemaMap.values());

  const nodes = finalSchemas.map((schema) => ({
    ...schema,
    nodeType: "collection",
    collectionDef: schema,
    path:
      schema.path ||
      `/collection/${(schema.slug || schema.name || schema._id || "").toLowerCase()}`,
    tenantId: tenantId || "global",
  }));

  contentStore.sync(nodes as unknown as ContentNode[]);

  if (db) {
    const dbWithReconcile = db as IDBAdapter & { reconcile?: () => Promise<unknown> };
    if (typeof dbWithReconcile.reconcile === "function") await dbWithReconcile.reconcile();
    const collectionAdapter = db.collection as
      | (IDBAdapter["collection"] & { ensureSystemTables?: () => Promise<unknown> })
      | undefined;
    if (collectionAdapter?.ensureSystemTables) await collectionAdapter.ensureSystemTables();
  }
}

/**
 * Build the schema literal persisted into a regenerated collection `.ts` file.
 *
 * A regeneration must round-trip the *whole* collection definition, not a
 * hand-picked subset. The previous literal kept only name/slug/icon/description/
 * fields, so a DB-backed collection that self-healed its source file silently
 * lost every behavioural flag — `revision`/`revisionLimit` (revision tests then
 * failed with `REVISIONS_DISABLED` after the watcher reconciled the stripped
 * file back over the content node), `livePreview`, `order`, `permissions`, hooks.
 *
 * Runtime-only state is excluded: hot flags and derived lookup indexes all start
 * with `_`, and `path`/`tenantId`/`id` belong to the content node, not the
 * reusable collection definition.
 */
export function buildRegeneratedSchemaDefinition(
  schema: Schema,
  slug: string,
): Record<string, unknown> {
  const definition: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "_id" || key === "id" || key === "path" || key === "tenantId") continue;
    // `_hasActiveWidgets`, `_fieldValidators`, `_collectionMeta`, … are computed
    // per boot and must never be frozen into a source file.
    if (key.startsWith("_")) continue;
    if (value === undefined || typeof value === "function") continue;
    definition[key] = value;
  }

  return {
    ...definition,
    name: schema.name || slug,
    slug,
    icon: schema.icon || "mdi:database",
    description: schema.description || "",
    fields: schema.fields || [],
  };
}

/**
 * Bootstrap: regenerates .ts collection files from database schemas when
 * config/collections/ is empty. Prevents blank state after cache clears.
 */
async function bootstrapCollectionFilesFromDb(
  dbSchemas: Schema[],
  tenantId?: string | null,
): Promise<void> {
  // Defensive: if the sandbox module is stripped from the artifact, skip the
  // sandbox guard instead of crashing the content engine on startup.
  let isLocalBenchmarkSandbox = () => false;
  let assertLiveDataWriteAllowed = (_filePath: string) => {};
  try {
    const sb = await loadBenchmarkSandboxModule();
    isLocalBenchmarkSandbox = sb.isLocalBenchmarkSandbox;
    assertLiveDataWriteAllowed = sb.assertLiveDataWriteAllowed;
  } catch (error) {
    logger.debug("[engine.server] suppressed error", error);
  }

  if (isLocalBenchmarkSandbox()) {
    return;
  }

  // Tenant-aware: live collections regenerate under the tenant's own collection
  // root (config/<tenant>/collections), never the flat global root — otherwise a
  // multi-tenant self-heal writes files to a scope nothing reads.
  const baseDir = path.resolve(getCollectionsPath(tenantId));
  await fs.mkdir(baseDir, { recursive: true });
  const testDir = path.resolve(process.cwd(), "config", "test-collections");
  let testDirEnsured = false;

  const SYSTEM_COLLECTIONS = new Set(["redirects", "404_logs", "redirects_mv", "benchmarkstable"]);
  let skipBenchmarks = false;
  let isBenchmarkArtifact = (_name: string) => false;
  try {
    const benchmarkRuntime = await loadBenchmarkRuntimeModule();
    skipBenchmarks = !benchmarkRuntime.isBenchmarkRuntime();
    isBenchmarkArtifact = benchmarkRuntime.isBenchmarkArtifact;
  } catch (error) {
    logger.debug("[engine.server] suppressed error", error);
  } // module unavailable (stripped build) — bootstrap everything

  for (const schema of dbSchemas) {
    const slug = String(schema.slug || schema._id || schema.name || "")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "");
    if (!slug || SYSTEM_COLLECTIONS.has(slug)) continue;
    if (skipBenchmarks && isBenchmarkArtifact(`${slug}.ts`)) continue;
    if (!Array.isArray(schema.fields) || schema.fields.length === 0) continue;

    const fileName = `${slug}.ts`;
    // 🧪 Route bench/test/mock/openapi collections to config/test-collections/
    const TEST_COLLECTION_PREFIXES = ["bench", "mock", "test", "openapi", "iso_"];
    const isTestHarness =
      process.env.TEST_MODE === "true" ||
      process.env.VITEST === "true" ||
      process.env.BUN_TEST === "true" ||
      process.env.BENCHMARK === "true";
    const isTestCollection =
      isTestHarness ||
      TEST_COLLECTION_PREFIXES.some((p) => slug.startsWith(p)) ||
      slug === "openapitarget";
    const targetDir = isTestCollection ? testDir : baseDir;
    // Only create test/ dir when a test collection actually needs to be written
    if (isTestCollection && !testDirEnsured) {
      await fs.mkdir(testDir, { recursive: true });
      testDirEnsured = true;
    }
    const filePath = path.join(targetDir, fileName);

    // Skip if file already exists
    try {
      await fs.access(filePath);
      continue;
    } catch (error) {
      logger.debug("[engine.server] suppressed error", error);
    }

    const content = `/**
 * @file ${isTestCollection ? "config/test-collections/" : "config/collections/"}${fileName}
 * @description ${schema.name || slug} — regenerated from database.
 */
import type { Schema } from '@src/content/types';

export const schema: Schema = ${JSON.stringify(buildRegeneratedSchemaDefinition(schema, slug), null, 2)};
`;
    assertLiveDataWriteAllowed(filePath);
    await fs.writeFile(filePath, content, "utf-8");
    logger.debug(
      `[Bootstrap] Regenerated collection file: ${isTestCollection ? "config/test-collections/" : "config/collections/"}${fileName}`,
    );
  }

  // Trigger compilation
  try {
    const { compile } = await loadCompileModule();
    await compile({
      userCollections: baseDir,
      compiledCollections: getCompiledCollectionsPath(tenantId),
      tenantId: tenantId ?? undefined,
    });
  } catch (e) {
    logger.warn("[Bootstrap] Compilation after regeneration failed:", e);
  }
}

async function hasAnyCollectionSourceFiles(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        return true;
      }
      if (entry.isDirectory()) {
        if (await hasAnyCollectionSourceFiles(path.join(dir, entry.name))) return true;
      }
    }
  } catch {
    // Missing collections directory simply means no source files exist yet.
  }
  return false;
}

function extractBootstrapDbSchemas(dbNodes: ContentNode[]): Schema[] {
  const schemas: Schema[] = [];
  for (const node of dbNodes) {
    if (node.nodeType !== "collection") continue;
    let def: unknown = node.collectionDef;
    if (typeof def === "string") {
      try {
        def = JSON.parse(def);
      } catch {
        continue;
      }
    }
    if (!def || typeof def !== "object") continue;
    const schema = def as Schema;
    if (!Array.isArray(schema.fields) || schema.fields.length === 0) continue;
    schemas.push({
      ...schema,
      _id: schema._id || node._id,
      name: schema.name || node.name,
      path: schema.path || node.path,
      icon: schema.icon || node.icon,
    });
  }
  return schemas;
}

export const contentService = {
  async fullReload(
    tenantId?: string | null,
    skipReconciliation = false,
    adapter?: IDBAdapter,
    changedFile?: string | null,
  ): Promise<void> {
    markFileDirty(changedFile);
    if (process.env.BENCHMARK_DEBUG === "true") {
      logger.debug(
        `[RECONCILE] fullReload triggered. Tenant: ${tenantId}, target: ${changedFile || "ALL"}`,
      );
    }

    const dbAdapter = adapter || (await (await loadDbModule()).getDb());
    if (!dbAdapter) return;

    const isIncremental = !!(changedFile && changedFile.endsWith(".js"));

    // Full reload: prefix-clear schema:* in L1/L2 (invalidateByCategory pattern does not match schema keys)
    if (!isIncremental) {
      await invalidateSchemaCache(tenantId ?? null);
    }

    if (isIncremental) {
      await this.handleIncrementalReload(changedFile!, tenantId, dbAdapter);
      return;
    }

    const targetDir = getCompiledCollectionsPath(tenantId);
    let schemas = await scanCompiledCollections(targetDir);

    if (skipReconciliation) {
      await this.fastSyncStore(schemas, tenantId, dbAdapter);
      return;
    }

    // 1. Fetch DB nodes, filesystem categories, and GUI manifest overrides
    const [dbResult, initialCategoryNodes, manifestOrder, manifestStructure] = await Promise.all([
      dbAdapter.content.nodes.getStructure("flat", {
        tenantId: tenantId as DatabaseId,
        // A caller-scoped read must not bypass the tenant predicate; only a
        // genuinely global request (tenantId null/empty) uses system scope.
        ...(tenantId ? {} : withSystemScope("bootstrap")),
      }),
      generateCategoryNodesFromPaths(schemas, tenantId),
      getCollectionOrder(tenantId ?? null),
      getStructureNodes(tenantId ?? null),
    ]);
    let categoryNodes = initialCategoryNodes;
    const dbNodes = dbResult.success ? [...dbResult.data] : [];

    // Self-heal disk files when compiled + source collections are completely absent
    // (e.g. container redeploy over a persistent DB or DB-seeded demo tenant),
    // but never during an explicit file deletion (`changedFile` present).
    if (schemas.length === 0 && !changedFile && dbNodes.length > 0) {
      const hasSources = await hasAnyCollectionSourceFiles(getCollectionsPath(tenantId));
      if (!hasSources) {
        const dbSchemas = extractBootstrapDbSchemas(dbNodes);
        if (dbSchemas.length > 0) {
          await bootstrapCollectionFilesFromDb(dbSchemas, tenantId);
          markFileDirty();
          schemas = await scanCompiledCollections(targetDir);
          if (schemas.length > 0) {
            categoryNodes = await generateCategoryNodesFromPaths(schemas, tenantId);
          }
        }
      }
    }

    // Merge GUI categories from manifest when missing in DB (e.g. after cache clear)
    const knownIds = new Set(dbNodes.map((n) => n._id?.toString()));
    for (const snap of manifestStructure) {
      if (knownIds.has(snap._id)) continue;
      dbNodes.push({
        _id: snap._id as DatabaseId,
        name: snap.name,
        path: snap.path,
        nodeType: snap.nodeType,
        parentId: snap.parentId as DatabaseId | undefined,
        order: snap.order ?? 999,
        icon: snap.icon ?? "mdi:folder",
        source: snap.source ?? "builder",
        translations: [],
        tenantId: tenantId as DatabaseId,
      } as unknown as ContentNode);
      knownIds.add(snap._id);
    }

    // 2. Calculate
    const { operations, prunedPaths } = this.calculateReconciledOperations(
      schemas,
      dbNodes,
      categoryNodes,
      tenantId,
      manifestOrder,
    );

    // 3. Persist
    await Promise.all([
      ensurePhysicalModels(schemas, dbAdapter),
      this.syncStoreAndDatabase(operations, prunedPaths, tenantId ?? null, dbAdapter),
    ]);

    // 🚀 Pre-warm SDK schema LRU + adapter table registry so first write hits in-memory cache
    try {
      const { prewarmCollectionSchemas } = await loadSchemaStoreModule();
      prewarmCollectionSchemas(schemas, dbAdapter, tenantId);
    } catch (error) {
      logger.debug("[engine.server] suppressed error", error);
    }

    // 4. Invalidate navigation L1/L2 + broadcast
    await notifyContentUpdate(tenantId);
  },

  async fastSyncStore(schemas: Schema[], tenantId?: string | null, dbAdapter?: IDBAdapter) {
    // skipReconciliation skips orphan pruning, not physical columns. Without
    // createModel the runtime table registry never learns materialized fields,
    // so a number patch rewrites the JSON blob (and PostgreSQL then builds a
    // lazy expression index on `data->>'field'`).
    if (dbAdapter && schemas.length > 0) {
      try {
        await ensurePhysicalModels(schemas, dbAdapter);
      } catch (err) {
        logger.warn(
          `[RECONCILE] Physical model ensure failed during schema sync: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    const nodes = schemas.map((s) => ({
      ...s,
      nodeType: "collection",
      collectionDef: s,
      path: getSchemaPath(s),
      tenantId: tenantId || "global",
    })) as unknown as ContentNode[];
    contentStore.sync(nodes);
    // 🚀 Pre-warm SDK schema LRU + adapter table registry so first write hits in-memory cache
    const { prewarmCollectionSchemas } = await loadSchemaStoreModule();
    prewarmCollectionSchemas(schemas, dbAdapter, tenantId);
  },

  /**
   * True when a source collection .ts file still exists on disk for a DB node.
   *
   * The content watcher can trigger a full reload mid-compile (the compiler
   * replaces the compiled .js atomically: delete → rewrite), so a scan may
   * briefly not see a file that still exists. Pruning a filesystem node is only
   * safe when its SOURCE is really gone — otherwise a collection-save would
   * race its own watcher echo and delete the structure node it just wrote.
   */
  hasSourceCollectionFile(node: ContentNode, tenantId?: string | null): boolean {
    const dirs = new Set<string>([
      getCollectionsPath(tenantId),
      getCollectionsPath(null),
      path.resolve(process.cwd(), "config", "collections"),
      path.resolve(process.cwd(), "config", "test-collections"),
    ]);

    const bases = new Set<string>();
    const pathPart = (node.path || "")
      .replace(/^\/collection\//, "")
      .replace(/^\/+/, "")
      .toLowerCase();
    if (pathPart) bases.add(pathPart);
    for (const raw of [
      node._id,
      node.name,
      (node.collectionDef as { slug?: string } | undefined)?.slug,
    ]) {
      if (!raw) continue;
      const cleaned = String(raw)
        .replace(/^\/collection\//, "")
        .replace(/^\/+/, "")
        .replace(/[\\/]/g, "")
        .toLowerCase();
      if (cleaned) bases.add(cleaned);
    }

    for (const dir of dirs) {
      for (const base of bases) {
        const candidate = path.resolve(dir, `${base}.ts`);
        if (!candidate.toLowerCase().startsWith(dir.toLowerCase() + path.sep)) continue;
        if (existsSync(candidate)) return true;
      }
    }
    return false;
  },

  calculateReconciledOperations(
    schemas: Schema[],
    dbNodes: ContentNode[],
    categoryNodes: ContentNode[],
    tenantId?: string | null,
    manifestOrder: Record<string, number> = {},
  ) {
    const operations: ContentNode[] = [];
    const processedPaths = new Set<string>();

    // 🛡️ HARDENING: Ensure we only map nodes with valid paths
    const dbMapByPath = new Map(dbNodes.filter((n) => !!n.path).map((n) => [n.path!, n]));

    const categoryIdMap = new Map(
      categoryNodes.filter((c) => !!c.path).map((c) => [c.path!, c._id]),
    );

    operations.push(...categoryNodes);
    for (const cat of categoryNodes) if (cat.path) processedPaths.add(cat.path);

    const now = dateToISODateString(new Date());

    for (const schema of schemas) {
      // 🚀 PATH RECOVERY: Ensure schema has a valid path derived from ID if missing
      const schemaPath = getSchemaPath(schema);

      let existing = dbMapByPath.get(schemaPath);
      if (!existing && schema.name) {
        const potentialDuplicates = Array.from(dbMapByPath.values()).filter(
          (n) => n.name === schema.name,
        );
        existing = potentialDuplicates[0];
        if (potentialDuplicates.length > 1) {
          for (let i = 1; i < potentialDuplicates.length; i++) {
            if (potentialDuplicates[i].path) dbMapByPath.delete(potentialDuplicates[i].path!);
          }
        }
      }

      const parentId =
        existing?.parentId ??
        categoryIdMap.get(schemaPath.split("/").slice(0, -1).join("/")) ??
        undefined;
      const schemaId = String(
        schema._id || existing?._id || schema.slug || schema.name || "unknown",
      );
      const manifestVal = explicitOrder(
        manifestOrder[schemaId] ?? manifestOrder[schemaId.toLowerCase()],
      );
      const manifestSort = resolveCollectionOrder({
        schemaOrder: schema.order,
        existingOrder: existing?.order,
        lastDeclaredOrder: (existing?.collectionDef as Schema | undefined)?.order,
        manifestOrder: manifestVal,
      });
      const hasChanged =
        !existing ||
        existing.source !== "filesystem" ||
        existing.name !== String(schema.name) ||
        existing.parentId !== parentId ||
        existing.order !== manifestSort;

      const node: ContentNode = {
        ...existing,
        _id: schemaId as DatabaseId,
        path: schemaPath,
        name: String(schema.name),
        icon: schema.icon || "bi:file",
        nodeType: "collection",
        collectionDef: schema,
        tenantId: tenantId as DatabaseId,
        parentId: parentId,
        createdAt: existing?.createdAt || now,
        updatedAt: hasChanged ? now : existing?.updatedAt || now,
        order: manifestSort,
        translations: schema.translations || [],
        source: "filesystem",
      };

      operations.push(node);
      processedPaths.add(node.path!);
      if (existing?.path) dbMapByPath.delete(existing.path);
    }

    const preservedNodes: ContentNode[] = [];
    const prunedPaths: string[] = [];
    for (const [path, dbNode] of dbMapByPath.entries()) {
      if (processedPaths.has(path)) continue;

      // 🚀 SMART PRUNING: Only prune filesystem-backed nodes no longer on disk.
      // Builder/API categories and organizational nodes are preserved.
      const source = dbNode.source || "filesystem";

      // 🛡️ TRANSIENT-ABSENCE GUARD: the content watcher can trigger a full
      // reload mid-compile (the compiler replaces the compiled .js atomically:
      // delete → rewrite), so the scan may briefly not see a file that still
      // exists on disk. Pruning is only safe when the SOURCE .ts is really
      // gone — otherwise the just-saved node gets deleted from the DB and the
      // builder board falls back to an empty state.
      if (source === "filesystem" && dbNode.nodeType !== "category") {
        if (this?.hasSourceCollectionFile?.(dbNode, tenantId)) {
          if (process.env.BENCHMARK_DEBUG === "true") {
            logger.debug(`[Reconcile] Preserving transient node (source exists): ${path}`);
          }
          preservedNodes.push(dbNode);
        } else {
          if (process.env.BENCHMARK_DEBUG === "true") {
            logger.debug(
              `[Reconcile] Pruning stale filesystem node: ${path} (type: ${dbNode.nodeType})`,
            );
          }
          if (path) prunedPaths.push(path);
        }
      } else {
        if (process.env.BENCHMARK_DEBUG === "true") {
          logger.debug(`[Reconcile] Preserving API/Internal node: ${path} (source: ${source})`);
        }
        preservedNodes.push(dbNode);
      }
    }

    operations.push(...preservedNodes);
    return { operations, prunedPaths };
  },

  async syncStoreAndDatabase(
    operations: ContentNode[],
    prunedPaths: string[],
    tenantId: string | null,
    dbAdapter: IDBAdapter,
  ) {
    if (process.env.BENCHMARK_DEBUG === "true") {
      logger.debug(
        `[RECONCILE] Syncing ${operations.length} nodes and pruning ${prunedPaths.length} paths for tenant: ${tenantId || "global"}`,
      );
    }

    contentStore.clear(tenantId as string);
    contentStore.sync(operations);
    // 🚀 Keep SDK schema LRU in sync with reconciled schemas
    const collectionNodes = operations.filter(
      (op) => op.nodeType === "collection" && op.collectionDef,
    );
    if (collectionNodes.length > 0) {
      const { prewarmCollectionSchemas } = await loadSchemaStoreModule();
      prewarmCollectionSchemas(
        collectionNodes.map((op) => op.collectionDef as Schema),
        dbAdapter,
        tenantId,
      );
    }

    if (operations.length > 0) {
      const validUpdates = operations
        .filter((op) => {
          if (!op.path && process.env.BENCHMARK_DEBUG === "true") {
            logger.warn(`[RECONCILE] Skipping DB update for node without path: ${op._id}`);
          }
          return !!op.path;
        })
        .map((op) => ({ path: op.path!, id: op._id, changes: op }));

      if (validUpdates.length > 0) {
        await dbAdapter.content.nodes.bulkUpdate(validUpdates, {
          tenantId: tenantId as DatabaseId,
        });
      }
    }
    if (prunedPaths.length > 0) {
      await dbAdapter.content.nodes.deleteMany(prunedPaths, {
        tenantId: tenantId as DatabaseId,
      });
    }
  },

  async handleIncrementalReload(
    filePath: string,
    tenantId: string | null | undefined,
    dbAdapter: IDBAdapter,
    options?: { broadcast?: boolean },
  ): Promise<ContentNode | null> {
    const fullPath = path.resolve(filePath);

    if (!isSafeCollectionPath(fullPath)) {
      logger.error("[Incremental] Blocked unsafe schema path", {
        path: fullPath,
      });
      return null;
    }

    const stats = await stat(fullPath).catch(() => null);
    if (!stats) return null;

    const cacheKey = `schema:${fullPath}`;
    const cached = await cacheService.get<{
      mtime: number;
      hash: string;
      schema: Schema;
    }>(cacheKey, null, CacheCategory.SCHEMA);

    const moduleData = await loadSchema(fullPath, stats.mtimeMs);
    const schema = moduleData?.schema;
    if (!schema) return null;

    if (!validateSchemaFields(schema)) {
      logger.error("[Incremental] Skipping invalid schema", {
        path: fullPath,
        name: schema.name,
      });
      return null;
    }

    // Always enrich before cache checks — ensures path is set regardless of hit/miss
    const collectionsDir = getCompiledCollectionsPath(tenantId);
    enrichSchemaWithMetadata(schema, fullPath, collectionsDir);

    const hash = generateSchemaHash(schema);
    if (cached && cached.hash === hash) {
      await setSchemaCacheEntry(cacheKey, { ...cached, mtime: stats.mtimeMs }, schema);
      return null;
    }

    await setSchemaCacheEntry(cacheKey, { mtime: stats.mtimeMs, hash, schema }, schema);

    const now = dateToISODateString(new Date());
    const existingResult = await dbAdapter.content.nodes.getStructure("flat", {
      filter: { path: schema.path },
      tenantId: tenantId as DatabaseId,
    });
    const existing =
      existingResult.success && existingResult.data.length > 0 ? existingResult.data[0] : null;

    const node: ContentNode = {
      ...existing,
      _id: (schema._id || existing?._id || schema.slug || schema.name || "unknown") as DatabaseId,
      path: schema.path,
      name: String(schema.name),
      icon: schema.icon || "bi:file",
      nodeType: "collection",
      collectionDef: schema,
      tenantId: tenantId as DatabaseId,
      order: resolveCollectionOrder({
        schemaOrder: schema.order,
        existingOrder: existing?.order,
        lastDeclaredOrder: (existing?.collectionDef as Schema | undefined)?.order,
      }),
      translations: schema.translations || [],
      source: "filesystem",
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    await dbAdapter.content.nodes.bulkUpdate([{ path: node.path!, id: node._id, changes: node }], {
      tenantId: tenantId as DatabaseId,
    });
    contentStore.upsert(node);

    // Diff-only physical model provision (single schema — no 50ms sleeps)
    try {
      await ensurePhysicalModels([schema], dbAdapter);
    } catch (modelErr) {
      logger.warn(
        `[Incremental] createModel non-fatal for ${schema._id ?? schema.name}: ${modelErr}`,
      );
    }

    if (options?.broadcast !== false) {
      await notifyContentUpdate(tenantId);
    }

    return node;
  },

  /**
   * Processes all files queued via markFileDirty / flushChangedFiles in one batched pass.
   * Fires a single CONTENT_UPDATE event after all surgical updates complete.
   */
  async processChangedFiles(
    tenantId?: string | null,
    adapter?: IDBAdapter,
    options?: { requireFullReload?: boolean },
  ): Promise<void> {
    const changedFiles = flushChangedFiles();
    const dbAdapter = adapter || (await (await loadDbModule()).getDb());
    if (!dbAdapter) return;

    if (options?.requireFullReload || changedFiles.length === 0) {
      if (options?.requireFullReload) {
        await this.fullReload(tenantId, false, dbAdapter, null);
      }
      return;
    }

    const validFiles = changedFiles.filter((f) => f.endsWith(".js") && isSafeCollectionPath(f));

    if (validFiles.length === 0) {
      if (options?.requireFullReload) {
        await this.fullReload(tenantId, false, dbAdapter, null);
      }
      return;
    }

    if (validFiles.length === 1 && !options?.requireFullReload) {
      await this.handleIncrementalReload(validFiles[0], tenantId, dbAdapter);
      return;
    }

    await this.processBatchedIncrementalReload(validFiles, tenantId, dbAdapter);
  },

  /**
   * Parallel surgical updates for multiple changed files — one DB broadcast at the end.
   */
  async processBatchedIncrementalReload(
    filePaths: string[],
    tenantId?: string | null,
    adapter?: IDBAdapter,
  ): Promise<void> {
    const dbAdapter = adapter || (await (await loadDbModule()).getDb());
    if (!dbAdapter || filePaths.length === 0) return;

    const updates = await Promise.all(
      filePaths.map((filePath) =>
        // Per-file error isolation: one failing file (e.g. a DB error) must not
        // abort the whole batch and lose the other files' reloads.
        this.handleIncrementalReload(filePath, tenantId, dbAdapter, {
          broadcast: false,
        }).catch((err) => {
          logger.error(`[Incremental] Failed to reload ${filePath}`, err);
          return null;
        }),
      ),
    );

    const nodes = updates.filter((n): n is ContentNode => !!n);
    if (nodes.length > 0) {
      await notifyContentUpdate(tenantId, { batchSize: nodes.length });
    }
  },

  async getContentStructureFromDatabase(
    format: "flat" | "tree" = "flat",
    tenantId?: string | null,
    adapter?: IDBAdapter,
  ): Promise<any[]> {
    const db = adapter || (await (await loadDbModule()).getDb());
    if (!db) return [];
    const res = await db.content.nodes.getStructure(format as "flat" | "nested", {
      tenantId: tenantId as DatabaseId,
      // Only a global read (no tenant) may bypass the tenant predicate; a
      // tenant-scoped caller must never receive other tenants' structures.
      ...(tenantId ? {} : withSystemScope("bootstrap")),
      // Fresh read: callers use this right after structure writes (saves,
      // GUI reorders) — a stale cached empty list would render an empty
      // builder board even though the DB row exists.
      bypassCache: true,
    });
    return res.success ? res.data : [];
  },

  async reorderNodes(
    items: Array<{ id: string; parentId: string | null; order: number; path: string }>,
    tenantId?: string | null,
  ): Promise<void> {
    const db = await (await loadDbModule()).getDb();
    const result = await db!.content.nodes.reorderStructure(items, {
      tenantId: tenantId as DatabaseId,
    });
    // Never swallow a failed reorder: callers read the structure straight back and
    // return it to the client, so a silent failure ships a stale order as "saved".
    if (result && result.success === false) {
      throw new Error(result.message || "Failed to persist content structure reorder");
    }
    if (tenantId) logger.debug("Reordering nodes for tenant", { tenantId });
  },

  async upsertContentNodes(operations: any[], tenantId?: string | null, adapter?: IDBAdapter) {
    const dbAdapter = adapter || (await loadDbModule()).dbAdapter;
    if (!dbAdapter || operations.length === 0) return;

    const upsertOps = operations.filter((op) => op.type !== "delete");
    const deleteOps = operations.filter((op) => op.type === "delete");

    if (upsertOps.length > 0) {
      const updates = upsertOps
        .map((op) => {
          const id = op.node.id || op.node._id?.toString();
          if (!op.node.path) return null;
          return { path: op.node.path, id, changes: op.node };
        })
        .filter((u): u is NonNullable<typeof u> => u !== null);
      if (updates.length > 0) {
        const bulkResult = await dbAdapter.content.nodes.bulkUpdate(updates, {
          tenantId: tenantId as DatabaseId,
        });
        if (!bulkResult.success) {
          throw new Error(
            bulkResult.message ||
              bulkResult.error?.message ||
              "[ContentService] bulkUpdate failed for structure nodes",
          );
        }
      }
    }

    if (deleteOps.length > 0) {
      const pathsToDelete = deleteOps.map((op) => op.node.path).filter((p): p is string => !!p);
      if (pathsToDelete.length > 0) {
        const deleteResult = await dbAdapter.content.nodes.deleteMany(pathsToDelete, {
          tenantId: tenantId as DatabaseId,
        });
        if (!deleteResult.success) {
          throw new Error(
            deleteResult.message ||
              deleteResult.error?.message ||
              "[ContentService] deleteMany failed for structure nodes",
          );
        }
        const deletedCount = deleteResult.data?.deletedCount ?? 0;
        if (deletedCount !== pathsToDelete.length) {
          // DELETE is idempotent: a node that was already removed (e.g. a
          // category that only ever existed in the organizational manifest)
          // must not fail the whole save. Re-read once and only fail when a
          // requested path really survived the delete.
          const readOptions = {
            tenantId: (tenantId ?? null) as DatabaseId | null,
            // Only a genuinely global request (no tenant) may bypass the tenant
            // predicate: with a live tenantId, `withSystemScope` empties the
            // clause and this re-read would see every tenant's nodes.
            ...(tenantId ? {} : withSystemScope("bootstrap")),
            bypassCache: true,
          };
          const remaining = await dbAdapter.content.nodes.getStructure("flat", readOptions);
          const remainingPaths = new Set(
            (remaining.success ? remaining.data : []).map((node) => String(node.path ?? "")),
          );
          let survivors = pathsToDelete.filter((deletePath) => remainingPaths.has(deletePath));
          // A tenantless/global caller reads with `withSystemScope("bootstrap")`
          // (seeing nodes seeded under `"global"` or non-null tags). Mirror that
          // scope on deleteMany when tenantId is unset — never for a real tenant.
          if (survivors.length > 0 && !tenantId) {
            const scopedDelete = await dbAdapter.content.nodes.deleteMany(survivors, {
              tenantId: null,
              ...(tenantId ? {} : withSystemScope("bootstrap")),
            });
            if (scopedDelete.success) {
              const afterScoped = await dbAdapter.content.nodes.getStructure("flat", readOptions);
              const afterPaths = new Set(
                (afterScoped.success ? afterScoped.data : []).map((node) =>
                  String(node.path ?? ""),
                ),
              );
              survivors = pathsToDelete.filter((deletePath) => afterPaths.has(deletePath));
            }
          }
          if (survivors.length > 0) {
            throw new Error(
              `[ContentService] Failed to delete ${survivors.length} structure node(s): ${survivors.join(", ")}`,
            );
          }
          logger.debug("[ContentService] Structure delete skipped already-absent nodes", {
            requested: pathsToDelete.length,
            deleted: deletedCount,
          });
        }
      }
    }
    contentStore.updateVersion();
  },

  /**
   * Point a category at a new path after its folder moved.
   * Deletes the old path first so SQL and Mongo both end on one row.
   */
  async replaceContentNodePaths(
    changes: { oldPath: string; node: ContentNode }[],
    tenantId?: string | null,
    adapter?: IDBAdapter,
  ): Promise<void> {
    const dbAdapter = adapter || (await loadDbModule()).dbAdapter;
    if (!dbAdapter || changes.length === 0) return;

    const oldPaths = changes.map((change) => change.oldPath).filter(Boolean);
    const removed = await dbAdapter.content.nodes.deleteMany(oldPaths, {
      tenantId: tenantId as DatabaseId,
    });
    if (!removed.success) {
      throw new Error(removed.message || "Failed to move a category path");
    }

    const saved = await dbAdapter.content.nodes.bulkUpdate(
      changes.map((change) => ({
        path: change.node.path!,
        id: change.node._id?.toString(),
        changes: change.node,
      })),
      { tenantId: tenantId as DatabaseId },
    );
    if (!saved.success) {
      throw new Error(saved.message || "Failed to store a moved category path");
    }
    contentStore.updateVersion();
  },

  async find(
    collection: string,
    query: QueryFilter<BaseEntity>,
    options?: FindOptions<BaseEntity> & { adapter?: IDBAdapter },
  ) {
    const { getDb } = await loadDbModule();
    const db = options?.adapter || (await getDb());
    if (!db) throw new Error("Database not initialized");
    return db.crud.findMany(collection, query, options);
  },

  async findOne(
    collection: string,
    query: QueryFilter<BaseEntity>,
    options?: FindOptions<BaseEntity> & { adapter?: IDBAdapter },
  ) {
    const { getDb } = await loadDbModule();
    const db = options?.adapter || (await getDb());
    if (!db) throw new Error("Database not initialized");
    return db.crud.findOne(collection, query, options);
  },

  async insert(
    collection: string,
    data: EntityCreate<BaseEntity>,
    options?: BaseQueryOptions & { adapter?: IDBAdapter },
  ) {
    const { getDb } = await loadDbModule();
    const db = options?.adapter || (await getDb());
    if (!db) throw new Error("Database not initialized");
    return db.crud.insert(collection, data, options);
  },

  async update(
    collection: string,
    id: string,
    data: EntityUpdate<BaseEntity>,
    options?: BaseQueryOptions & { adapter?: IDBAdapter },
  ) {
    const { getDb } = await loadDbModule();
    const db = options?.adapter || (await getDb());
    if (!db) throw new Error("Database not initialized");
    // Adapter contract: crud.update(collection, id, data, options) — id-first.
    return db.crud.update(collection, id as DatabaseId, data, options);
  },

  async delete(
    collection: string,
    id: string,
    options?: BaseQueryOptions & { adapter?: IDBAdapter },
  ) {
    const { getDb } = await loadDbModule();
    const db = options?.adapter || (await getDb());
    if (!db) throw new Error("Database not initialized");
    // Adapter contract: crud.delete(collection, id, options) — id-first.
    return db.crud.delete(collection, id as DatabaseId, options);
  },

  async search(query: string, options?: BaseQueryOptions) {
    logger.debug(`[RECONCILE] search: ${query}`, { options });
    return { success: true, items: [], total: 0 };
  },

  async scanCompiledCollections() {
    return scanCompiledCollections();
  },
};

export type RefreshMode = "full" | "schemas" | "incremental";

export interface RefreshOptions {
  mode?: RefreshMode;
  adapter?: IDBAdapter;
  skipReconciliation?: boolean;
  changedFile?: string | null;
  requireFullReload?: boolean;
}

/** Unified refresh entry point — replaces scattered fullReload / refreshCollectionsCache paths. */
export async function refreshContent(
  tenantId?: string | null,
  options: RefreshOptions = {},
): Promise<void> {
  // 🛡️ BENCHMARK CONTENT MODE: benchmark servers create collections via the DB
  // (no config files) — "full" reconciliation would prune them as orphans on
  // every boot. Schema mode (refreshCollectionsCache) reads content_nodes and
  // BOOTSTRAPS config files from the DB schemas when none exist, so the store
  // and file system converge exactly like a GUI-built production deployment.
  const mode =
    options.mode ??
    (process.env.TEST_MODE === "true" || process.env.BENCHMARK === "true" ? "schemas" : "full");

  if (mode === "schemas") {
    return refreshCollectionsCache(tenantId, options.adapter);
  }

  if (mode === "incremental") {
    if (options.changedFile) {
      const dbAdapter = options.adapter || (await (await loadDbModule()).getDb());
      if (!dbAdapter) return;
      await contentService.handleIncrementalReload(options.changedFile, tenantId, dbAdapter);
      return;
    }
    return contentService.processChangedFiles(tenantId, options.adapter, {
      requireFullReload: options.requireFullReload,
    });
  }

  const dbAdapter = options.adapter || (await (await loadDbModule()).getDb());
  if (!dbAdapter) return;
  await contentService.fullReload(
    tenantId,
    options.skipReconciliation ?? false,
    dbAdapter,
    options.changedFile ?? null,
  );
}

// ─── Dev filesystem watcher ────────────────────────────────────────────────────

let _watcher: FSWatcher | null = null;
let _debounceTimer: NodeJS.Timeout | null = null;
let _isReloading = false;
let _pendingFullReload = false;

/** Initializes the file system watcher for the compiled collections directory. */
export function startContentWatcher() {
  const targetDir = getCompiledCollectionsPath();

  // Idempotent: one watcher per process. Re-calls (per-tenant init, HMR re-entry)
  // must not stack duplicate listeners or leak the previous FSWatcher handle.
  if (_watcher) {
    return () => {};
  }

  // Once per process — not on every HMR re-entry of this module in theory, but key is stable
  logger.once("content-watcher-start", "info", `[Watcher] Monitoring collections at: ${targetDir}`);

  if (!existsSync(targetDir)) {
    logger.warn(`[Watcher] Target directory does not exist: ${targetDir}`);
    return () => {};
  }

  _watcher = watch(targetDir, { recursive: true }, (eventType, filename) => {
    if (!filename || !filename.endsWith(".js")) return;

    const filePath = path.join(targetDir, filename);
    const fileExists = existsSync(filePath);
    const isDelete = eventType === "rename" && !fileExists;

    markFileDirty(filePath);
    if (isDelete) _pendingFullReload = true;

    if (_debounceTimer) clearTimeout(_debounceTimer);

    _debounceTimer = setTimeout(async () => {
      if (_isReloading) return;

      try {
        _isReloading = true;
        await contentService.processChangedFiles(null, undefined, {
          requireFullReload: _pendingFullReload,
        });
        logger.debug(`[Watcher] Content system re-synchronized (batched)`);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        // Gracefully ignore — Vite module runner closes during dev server shutdown
        if (error.message?.includes("Vite module runner has been closed")) {
          return;
        }
        logger.error("[Watcher] Failed to reload content system", {
          filename,
          message: error.message,
          stack: error.stack,
        });
      } finally {
        _pendingFullReload = false;
        _isReloading = false;
      }
    }, 400);
  });

  return () => {
    if (_watcher) {
      _watcher.close();
      _watcher = null;
    }
    if (_debounceTimer) {
      clearTimeout(_debounceTimer);
      _debounceTimer = null;
    }
    _pendingFullReload = false;
  };
}
