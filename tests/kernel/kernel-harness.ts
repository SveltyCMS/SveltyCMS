/**
 * @file tests/kernel/kernel-harness.ts
 * @description Zero-mock in-process Kernel Test Harness for SveltyCMS
 * (equivalent to Drupal's `KernelTestBase`, faster and strictly isolated).
 *
 * Features:
 * - Boots a real `:memory:` `SQLiteAdapter` with full system table provisioning
 * - Registers and provisions arbitrary collection schemas via `adapter.createModel()`
 * - Wires real `CollectionsNamespace` and `DraftsNamespace` over an in-memory schema registry
 * - Optional global adapter + `contentStore` binding for core services (`ContentPackageService`)
 * - Deterministic teardown clearing L1/L2 caches, schema caches, and disconnecting SQLite
 */

import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { cacheService } from "@src/databases/cache/cache-service";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import { clearSchemaCache } from "@src/services/sdk/namespaces/collections/schema-store";
import { DraftsNamespace } from "@src/services/sdk/namespaces/drafts-namespace";
import type { LocalApiOptions } from "@src/services/sdk/namespaces/types";
import { forgetWorkflowPresence } from "@src/services/background/workflow-presence";
import { settingsService, type PrivateEnv } from "@src/services/core/settings-service";
import { contentStore } from "@stores/content-registry.svelte";
import { getGlobal, setGlobal } from "@utils/native-utils";
import type { DatabaseId, DatabaseResult } from "@src/databases/db-interface";
import type { Schema } from "@src/content/types";

const GLOBAL_ADAPTER_KEY = "__DB_ADAPTER_INSTANCE__";
const GLOBAL_BOOT_PHASE_KEY = "__BOOT_PHASE__";
const GLOBAL_INIT_PROMISE_KEY = "__DB_INIT_PROMISE__";

/** Minimal authenticated actor shape accepted by LocalCMS namespaces. */
export interface KernelUser {
  _id: string;
  email: string;
  role: string;
  isAdmin: boolean;
  username?: string;
}

/** Configuration options for booting a kernel test harness. */
export interface KernelHarnessOptions {
  /** Collection schemas to register and provision in `:memory:` SQLite. */
  schemas?: Schema[];
  /** Default tenant scope applied by convenience helpers (`null` = single-tenant). */
  tenantId?: DatabaseId | null;
  /**
   * Bind the in-memory adapter to the global `dbAdapter` proxy and register schemas
   * into `contentStore` so singleton core services (e.g. `contentPackageService`)
   * execute directly against this kernel's SQLite instance. Automatically restored
   * on `dispose()`.
   */
  bindGlobals?: boolean;
}

/** Options accepted by `countEntries`. */
export interface KernelCountOptions {
  tenantId?: DatabaseId | null;
  filter?: Record<string, unknown>;
  user?: KernelUser;
  system?: boolean;
  publicationFilter?: "published" | "draft" | "all";
}

/** In-process kernel environment backed by a real `:memory:` SQLite adapter. */
export interface KernelHarness {
  readonly adapter: SQLiteAdapter;
  readonly collections: CollectionsNamespace;
  readonly drafts: DraftsNamespace;
  readonly defaultUser: KernelUser;
  registerSchema(schema: Schema): Promise<void>;
  createEntry<T = Record<string, unknown>>(
    collectionId: string,
    data: Record<string, unknown>,
    options?: Partial<LocalApiOptions>,
  ): Promise<T>;
  getEntry<T = Record<string, unknown>>(
    collectionId: string,
    entryId: string,
    options?: Partial<LocalApiOptions>,
  ): Promise<T | null>;
  updateEntry<T = Record<string, unknown>>(
    collectionId: string,
    entryId: string,
    data: Record<string, unknown>,
    options?: Partial<LocalApiOptions>,
  ): Promise<T>;
  countEntries(collectionId: string, options?: KernelCountOptions): Promise<number>;
  dispose(): Promise<void>;
}

/** Unwraps a `DatabaseResult<T>` or throws a descriptive error with adapter context. */
export function unwrapResult<T>(result: DatabaseResult<T>, context = "Database operation"): T {
  if (!result.success) {
    throw new Error(`${context} failed: ${result.message ?? result.error?.message ?? "unknown"}`);
  }
  return result.data;
}

type ProvisionableAdapter = SQLiteAdapter & { provision: () => Promise<void> };
type ContentSystemOverride = ConstructorParameters<typeof CollectionsNamespace>[1];

/**
 * Boots a clean, zero-mock SveltyCMS kernel backed by an in-memory SQLite database.
 */
export async function createKernelHarness(
  options: KernelHarnessOptions = {},
): Promise<KernelHarness> {
  const defaultTenantId = options.tenantId ?? null;
  const bindGlobals = options.bindGlobals !== false;

  // Evict module-level caches from any prior harness so each boot starts hermetic.
  CollectionsNamespace.evictRequestCache();
  clearSchemaCache();
  await cacheService.invalidateAll();
  forgetWorkflowPresence();

  const adapter = new SQLiteAdapter();
  const conn = await adapter.connect(":memory:");
  if (!conn.success) {
    throw new Error(
      `Kernel harness failed to connect :memory: SQLite: ${conn.message ?? "unknown error"}`,
    );
  }
  await (adapter as unknown as ProvisionableAdapter).provision();

  const schemaByKey = new Map<string, Schema>();
  const uniqueSchemas: Schema[] = [];

  const previousGlobalAdapter = bindGlobals ? getGlobal<unknown>(GLOBAL_ADAPTER_KEY) : undefined;
  const previousBootPhase = bindGlobals ? getGlobal<unknown>(GLOBAL_BOOT_PHASE_KEY) : undefined;
  const previousInitPromise = bindGlobals ? getGlobal<unknown>(GLOBAL_INIT_PROMISE_KEY) : undefined;
  if (bindGlobals) {
    setGlobal(GLOBAL_ADAPTER_KEY, adapter);
    setGlobal(GLOBAL_BOOT_PHASE_KEY, "READY");
    setGlobal(GLOBAL_INIT_PROMISE_KEY, Promise.resolve({ adapter, auth: null }));
    contentStore.clear();
    // Warm global + default-tenant settings snapshots against this `:memory:` adapter so
    // detached post-write hooks (audit/indexnow) never trigger a cold `ensureFullInitialization()`.
    const settingsOverrides = {
      dbAdapter: adapter,
      getPrivateEnv: () => ({}) as PrivateEnv,
    };
    await settingsService.loadSettingsCache("global", settingsOverrides);
    if (defaultTenantId && String(defaultTenantId) !== "global") {
      await settingsService.loadSettingsCache(String(defaultTenantId), settingsOverrides);
    }
  }

  const syncContentStore = (): void => {
    if (!bindGlobals) return;
    const key = defaultTenantId ? String(defaultTenantId) : "global";
    contentStore.setCollections(key, [...uniqueSchemas]);
    if (key !== "global") {
      contentStore.setCollections("global", [...uniqueSchemas]);
    }
  };

  const registerSchema = async (schema: Schema): Promise<void> => {
    const createResult = (await adapter.createModel(schema)) as DatabaseResult<unknown> | void;
    if (createResult && createResult.success === false) {
      throw new Error(
        `Kernel harness failed to provision model "${String(schema._id ?? schema.name)}": ${createResult.message ?? "unknown error"}`,
      );
    }

    const keys = [schema._id, schema.name, (schema as { slug?: string }).slug]
      .filter((k): k is string => typeof k === "string" && k.length > 0)
      .flatMap((k) => [k, k.toLowerCase()]);

    for (const key of keys) {
      schemaByKey.set(key, schema);
    }

    if (!uniqueSchemas.some((s) => s._id === schema._id)) {
      uniqueSchemas.push(schema);
    }
    syncContentStore();
  };

  for (const schema of options.schemas ?? []) {
    await registerSchema(schema);
  }

  const lookupSchema = (id: string): Schema | null =>
    schemaByKey.get(id) ?? schemaByKey.get(id.toLowerCase()) ?? null;

  const inMemoryContentSystem = {
    isInitialized: true,
    getCollection: async (id: string) => lookupSchema(id),
    getCollections: async () => [...uniqueSchemas],
    getAllCollections: async () => [...uniqueSchemas],
    getSchema: async (id: string) => lookupSchema(id),
    refresh: async () => undefined,
  };

  const collections = new CollectionsNamespace(
    adapter,
    inMemoryContentSystem as unknown as ContentSystemOverride,
  );
  const drafts = new DraftsNamespace(adapter, collections);

  const defaultUser: KernelUser = {
    _id: "kernel-admin-user",
    email: "kernel-admin@svelty.test",
    role: "admin",
    isAdmin: true,
    username: "kernel-admin",
  };

  const resolveOpts = (callOpts?: Partial<LocalApiOptions>): LocalApiOptions => {
    const hasExplicitTenant = callOpts !== undefined && "tenantId" in callOpts;
    const tenantId = hasExplicitTenant ? callOpts.tenantId : defaultTenantId;
    return {
      user: (callOpts?.user ?? defaultUser) as LocalApiOptions["user"],
      ...callOpts,
      tenantId,
    };
  };

  const createEntry = async <T = Record<string, unknown>>(
    collectionId: string,
    data: Record<string, unknown>,
    callOpts?: Partial<LocalApiOptions>,
  ): Promise<T> => {
    const res = (await collections.create(
      collectionId,
      data,
      resolveOpts(callOpts),
    )) as DatabaseResult<T>;
    return unwrapResult(res, `createEntry(${collectionId})`);
  };

  const getEntry = async <T = Record<string, unknown>>(
    collectionId: string,
    entryId: string,
    callOpts?: Partial<LocalApiOptions>,
  ): Promise<T | null> => {
    const res = (await collections.findById(collectionId, entryId, {
      bypassCache: true,
      bypassRequestCache: true,
      ...resolveOpts(callOpts),
    })) as DatabaseResult<T | null>;
    return unwrapResult(res, `getEntry(${collectionId}, ${entryId})`);
  };

  const updateEntry = async <T = Record<string, unknown>>(
    collectionId: string,
    entryId: string,
    data: Record<string, unknown>,
    callOpts?: Partial<LocalApiOptions>,
  ): Promise<T> => {
    const res = (await collections.update(
      collectionId,
      entryId,
      data,
      resolveOpts(callOpts),
    )) as DatabaseResult<T>;
    return unwrapResult(res, `updateEntry(${collectionId}, ${entryId})`);
  };

  const countEntries = async (
    collectionId: string,
    callOpts: KernelCountOptions = {},
  ): Promise<number> => {
    const hasExplicitTenant = "tenantId" in callOpts;
    const tenantId = hasExplicitTenant ? callOpts.tenantId : defaultTenantId;
    const res = (await collections.count(collectionId, {
      ...callOpts,
      user: callOpts.user ?? defaultUser,
      tenantId,
    })) as DatabaseResult<number>;
    return unwrapResult(res, `countEntries(${collectionId})`);
  };

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;

    // Allow detached post-write microtasks/audit writes to settle while SQLite is still open.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    CollectionsNamespace.evictRequestCache();
    clearSchemaCache();
    await cacheService.invalidateAll();
    forgetWorkflowPresence();

    if (bindGlobals) {
      settingsService.clearCache();
      contentStore.clear();
      setGlobal(GLOBAL_ADAPTER_KEY, previousGlobalAdapter ?? null);
      setGlobal(GLOBAL_BOOT_PHASE_KEY, previousBootPhase ?? "IDLE");
      setGlobal(GLOBAL_INIT_PROMISE_KEY, previousInitPromise ?? null);
    }

    await adapter.disconnect();
  };

  return {
    adapter,
    collections,
    drafts,
    defaultUser,
    registerSchema,
    createEntry,
    getEntry,
    updateEntry,
    countEntries,
    dispose,
  };
}
