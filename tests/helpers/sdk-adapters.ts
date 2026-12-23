/**
 * @file tests/helpers/sdk-adapters.ts
 * @description Shared in-memory test adapters and CRUD fixtures for the SDK
 * unit suites (`tests/unit/sdk/*`).
 *
 * Several CollectionsNamespace tests duplicated a minimal `TestAdapter extends
 * BaseAdapter` and a `crudWith(overrides)` stub factory with near-identical
 * defaults. This module consolidates them so the mock/override semantics stay in
 * one place; per-file specializations (e.g. a revision-counting adapter) extend
 * `TestAdapter` locally instead of re-declaring the base.
 *
 * Features:
 * - `TestAdapter`: a connected `BaseAdapter` carrying a caller-supplied CRUD
 *   lane set, with success-envelope `connect`/`disconnect` and an empty batch
 * - `crudWith`: builds a fully-stubbed `ICrudAdapter` of `vi.fn()` lanes whose
 *   defaults match the common fixtures; callers override only the lanes they use
 * - `mountCollections`: constructs a `CollectionsNamespace` and registers one or
 *   more schemas against it (the `new Namespace + registerSchema` pair repeated
 *   across the suites)
 */
import { vi } from "vitest";
import { BaseAdapter } from "@src/databases/core/base-adapter";
import type {
  DatabaseId,
  IBatchAdapter,
  ICrudAdapter,
  IDBAdapter,
} from "@src/databases/db-interface";
import { CollectionsNamespace } from "@src/services/sdk/namespaces/collections-namespace";
import type { Schema } from "@src/content/types";

/**
 * Minimal connected adapter — only the CRUD lanes the tests exercise. Callers
 * still cast to `IDBAdapter` (or `as never`) because a test adapter intentionally
 * omits the auth/content/media/system/monitoring domains.
 */
export class TestAdapter extends BaseAdapter {
  type = "sqlite";
  constructor(public crud: ICrudAdapter) {
    super();
    this.connected = true;
  }
  async connect(): Promise<{ success: boolean; data: undefined }> {
    return { success: true, data: undefined };
  }
  async disconnect(): Promise<{ success: boolean; data: undefined }> {
    return { success: true, data: undefined };
  }
  get batch(): IBatchAdapter {
    return {} as IBatchAdapter;
  }
}

/**
 * Build a fully-stubbed `ICrudAdapter`. Every lane is an independent `vi.fn()`
 * returning a success envelope, so a test can assert on call counts and override
 * only the lanes it exercises. The defaults are the union of the lanes the SDK
 * suites used locally (a superset is harmless: unexercised lanes are never
 * called and never asserted against).
 */
export function crudWith(overrides: Record<string, unknown> = {}): ICrudAdapter {
  return {
    findMany: vi.fn(async () => ({ success: true, data: [], total: 0 })),
    findOne: vi.fn(async () => ({ success: true, data: null })),
    findByIds: vi.fn(async () => ({ success: true, data: [] })),
    insert: vi.fn(async () => ({ success: true, data: {} })),
    update: vi.fn(async () => ({ success: true, data: {} })),
    updateMany: vi.fn(async () => ({ success: true, data: { modifiedCount: 0 } })),
    delete: vi.fn(async () => ({ success: true, data: undefined })),
    count: vi.fn(async () => ({ success: true, data: 0 })),
    streamMany: vi.fn(async () => ({ success: true, data: [] })),
    ...overrides,
  } as unknown as ICrudAdapter;
}

/** One schema to register on a freshly constructed namespace. */
export interface MountSchema {
  id: string;
  schema: Schema;
  tenantId?: DatabaseId;
}

/**
 * Construct a `CollectionsNamespace` around `adapter` and register every schema.
 * The registration is the same `new CollectionsNamespace(adapter)` +
 * `registerSchema(...)` pair the suites repeated, without changing the order or
 * the `tenantId` forwarding.
 */
export async function mountCollections(
  adapter: IDBAdapter,
  schemas: readonly MountSchema[],
): Promise<CollectionsNamespace> {
  const ns = new CollectionsNamespace(adapter);
  for (const { id, schema, tenantId } of schemas) {
    await ns.registerSchema(id, schema, tenantId);
  }
  return ns;
}
