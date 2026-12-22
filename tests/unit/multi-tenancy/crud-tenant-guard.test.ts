/**
 * @file tests/unit/multi-tenancy/crud-tenant-guard.test.ts
 * @description Fail-closed tenant guard for CRUD (no synthetic tenantId="global") and
 * guarded-namespace regression checks (R3/R4, collection.createModel reconcile).
 *
 * ### Features:
 * - fail-closed reject mode for missing tenantId on read/write lanes
 * - tenant propagation into write payloads and branded system-scope bypass
 * - guarded CRUD returns the inner promise directly; sync throws reject observably
 * - insertMany copies only tenant-less rows
 * - createTenantGuardedNamespace accepts a trailing system-scope options bag
 * - single-tenant pass-through requires no tenantId
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type {
  BaseEntity,
  BaseQueryOptions,
  DatabaseId,
  ICrudAdapter,
} from "@src/databases/db-interface";

type TestGlobal = typeof globalThis & {
  __privateEnv?: Record<string, unknown>;
};

interface TestEntry extends BaseEntity {
  title?: string;
  views?: number;
}

const TENANT_A = "tenant-a" as DatabaseId;

vi.mock("@src/databases/config-state", () => ({
  getPrivateEnv: () => (globalThis as TestGlobal).__privateEnv,
  setPrivateEnv: (env: Record<string, unknown>) => {
    (globalThis as TestGlobal).__privateEnv = env;
  },
  loadPrivateConfig: () => Promise.resolve((globalThis as TestGlobal).__privateEnv),
  clearPrivateConfigCache: () => {},
}));

function createMockCrud() {
  return {
    find: vi.fn().mockResolvedValue({ success: true, data: [] }),
    findMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
    findPage: vi.fn().mockResolvedValue({
      success: true,
      data: { items: [], hasMore: false, pageSize: 50 },
    }),
    findOne: vi.fn().mockResolvedValue({ success: true, data: null }),
    findByIds: vi.fn().mockResolvedValue({ success: true, data: [] }),
    count: vi.fn().mockResolvedValue({ success: true, data: 0 }),
    exists: vi.fn().mockResolvedValue({ success: true, data: false }),
    aggregate: vi.fn().mockResolvedValue({ success: true, data: [] }),
    streamMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
    insert: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
    insertMany: vi.fn().mockResolvedValue({ success: true, data: [] }),
    update: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
    updateMany: vi.fn().mockResolvedValue({ success: true, data: { modifiedCount: 1 } }),
    upsert: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
    upsertMany: vi.fn().mockResolvedValue({ success: true, data: { upsertedCount: 1 } }),
    delete: vi.fn().mockResolvedValue({ success: true }),
    deleteMany: vi.fn().mockResolvedValue({ success: true, data: { deletedCount: 1 } }),
    restore: vi.fn().mockResolvedValue({ success: true }),
    atomicIncrement: vi.fn().mockResolvedValue({ success: true, data: { _id: "1", count: 2 } }),
  };
}

type MockCrud = ReturnType<typeof createMockCrud>;

describe("crud-tenant-guard", () => {
  let mockInner: MockCrud;
  let guard: ICrudAdapter;

  beforeEach(async () => {
    (globalThis as TestGlobal).__privateEnv = { MULTI_TENANT: true };

    const { createTenantGuardedCrud, resetGuardCache } =
      await import("@src/databases/crud-tenant-guard");
    const { resetSafeQueryCache } = await import("@src/utils/security/safe-query");

    resetGuardCache();
    resetSafeQueryCache();

    mockInner = createMockCrud();

    // Default boot mode is reject (fail-closed)
    guard = createTenantGuardedCrud(mockInner as unknown as ICrudAdapter, "reject");
  });

  describe("fail-closed under MULTI_TENANT", () => {
    it("throws on find when tenantId is missing", async () => {
      // The guard now throws synchronously (no async wrapper layer); wrap in an
      // async IIFE so the sync throw is still observable as a rejection.
      await expect((async () => guard.find<TestEntry>("posts", {}))()).rejects.toThrow(
        /Security Violation|tenant/i,
      );
      expect(mockInner.find).not.toHaveBeenCalled();
    });

    it("throws on insert when tenantId is missing", async () => {
      await expect(
        (async () => guard.insert<TestEntry>("posts", { title: "Hello" }))(),
      ).rejects.toThrow(/Security Violation|tenant/i);
      expect(mockInner.insert).not.toHaveBeenCalled();
    });

    it("allows find with explicit tenantId", async () => {
      await guard.find<TestEntry>("posts", {}, { tenantId: TENANT_A });
      expect(mockInner.find).toHaveBeenCalledWith("posts", {}, { tenantId: TENANT_A });
    });

    it("copies options.tenantId into insert data when data omits it", async () => {
      await guard.insert<TestEntry>("posts", { title: "Hello" }, { tenantId: TENANT_A });
      expect(mockInner.insert).toHaveBeenCalledWith(
        "posts",
        { title: "Hello", tenantId: TENANT_A },
        { tenantId: TENANT_A },
      );
    });

    it("preserves existing tenantId in write data", async () => {
      await guard.insert<TestEntry>(
        "posts",
        { title: "Hello", tenantId: TENANT_A },
        { tenantId: TENANT_A },
      );
      expect(mockInner.insert).toHaveBeenCalledWith(
        "posts",
        { title: "Hello", tenantId: TENANT_A },
        { tenantId: TENANT_A },
      );
    });

    it("allows branded systemScope for system ops", async () => {
      const { withSystemScope } = await import("@src/databases/system-tenant-scope");
      const opts = withSystemScope("scheduler") as unknown as BaseQueryOptions;
      await guard.find<TestEntry>("posts", {}, opts);
      expect(mockInner.find).toHaveBeenCalledWith("posts", {}, opts);
    });
  });

  describe("guarded CRUD wrapper regressions (R3/R4)", () => {
    it("R3: returns the inner promise directly (no async wrapper layer)", async () => {
      const { createTenantGuardedCrud } = await import("@src/databases/crud-tenant-guard");
      const innerPromise: Promise<{ success: true; data: TestEntry[] }> = Promise.resolve({
        success: true,
        data: [] as TestEntry[],
      });
      const find = vi.fn(() => innerPromise);
      const inner = { find } as unknown as ICrudAdapter;
      const batchGuard = createTenantGuardedCrud(inner, "reject");

      const result = batchGuard.find("posts", {}, { tenantId: TENANT_A });

      expect(result).toBe(innerPromise);
    });

    it("R3: a synchronous tenant throw is still observable as a rejection", async () => {
      const { createTenantGuardedCrud } = await import("@src/databases/crud-tenant-guard");
      const find =
        vi.fn<(collection: string, query: unknown, options?: unknown) => Promise<unknown>>();
      const inner = { find } as unknown as ICrudAdapter;
      const batchGuard = createTenantGuardedCrud(inner, "reject");

      await expect((async () => batchGuard.find("posts", {}))()).rejects.toThrow(
        /Security Violation|tenant/i,
      );
      expect(find).not.toHaveBeenCalled();
    });

    it("R4: insertMany copies only tenant-less rows", async () => {
      const { createTenantGuardedCrud } = await import("@src/databases/crud-tenant-guard");
      const insertMany = vi.fn<
        (
          collection: string,
          rows: Array<Record<string, unknown>>,
          options?: unknown,
        ) => Promise<{ success: true; data: unknown[] }>
      >(async () => ({ success: true, data: [] }));
      const inner = { insertMany } as unknown as ICrudAdapter;
      const batchGuard = createTenantGuardedCrud(inner, "reject");

      const withTenant = { title: "A", tenantId: TENANT_A };
      const withoutTenant = { title: "B" };

      await batchGuard.insertMany<TestEntry>("posts", [withTenant, withoutTenant], {
        tenantId: TENANT_A,
      });

      const rows = insertMany.mock.calls[0]![1];
      expect(rows[0]).toBe(withTenant); // already tenant-scoped — not copied
      expect(rows[1]).not.toBe(withoutTenant); // copied with the injected tenant
      expect(rows[1]).toEqual({ title: "B", tenantId: TENANT_A });
    });
  });

  describe("bypass mode", () => {
    it("passes through unchanged", async () => {
      const { createTenantGuardedCrud } = await import("@src/databases/crud-tenant-guard");
      const bypassGuard = createTenantGuardedCrud(mockInner as unknown as ICrudAdapter, "bypass");
      await bypassGuard.find<TestEntry>("posts", {});
      expect(mockInner.find).toHaveBeenCalledWith("posts", {}, undefined);
    });
  });

  describe("createTenantGuardedNamespace (collection.createModel reconcile)", () => {
    // The guard inspects the LAST argument as the options bag. `createModel(schema)`
    // therefore handed the schema to the guard and failed closed — physical-model
    // reconcile logged "Security Violation on collection.createModel" on every boot.
    const makeNamespace = async () => {
      const { createTenantGuardedNamespace } = await import("@src/databases/crud-tenant-guard");
      const inner = {
        createModel: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
      };
      return { inner, ns: createTenantGuardedNamespace(inner, "reject", "collection") };
    };

    it("accepts a system scope as the trailing options arg", async () => {
      const { withSystemScope } = await import("@src/databases/system-tenant-scope");
      const { inner, ns } = await makeNamespace();

      await expect(
        ns.createModel({ _id: "products", fields: [] }, undefined, withSystemScope("bootstrap")),
      ).resolves.toBeUndefined();
      expect(inner.createModel).toHaveBeenCalledTimes(1);
    });

    it("still fails closed when no options bag is supplied", async () => {
      const { inner, ns } = await makeNamespace();

      // The guard throws synchronously from the proxy; invoke the thunk so the
      // result is a Promise (Bun's runner rejects a bare function, unlike Vitest).
      await expect((async () => ns.createModel({ _id: "products", fields: [] }))()).rejects.toThrow(
        /Security Violation|tenant/i,
      );
      expect(inner.createModel).not.toHaveBeenCalled();
    });
  });

  describe("multi-tenant disabled", () => {
    it("passes through without requiring tenantId", async () => {
      (globalThis as TestGlobal).__privateEnv = { MULTI_TENANT: false };
      const { createTenantGuardedCrud, resetGuardCache } =
        await import("@src/databases/crud-tenant-guard");
      const { resetSafeQueryCache } = await import("@src/utils/security/safe-query");
      resetGuardCache();
      resetSafeQueryCache();

      const noMtGuard = createTenantGuardedCrud(mockInner as unknown as ICrudAdapter, "reject");
      // When MT is off, guard returns inner adapter directly — no wrapper layer.
      // Calls pass through with caller's exact arguments.
      await noMtGuard.find<TestEntry>("posts", {});
      expect(mockInner.find).toHaveBeenCalledWith("posts", {});

      await noMtGuard.insert<TestEntry>("posts", { title: "Hello" });
      expect(mockInner.insert).toHaveBeenCalledWith("posts", { title: "Hello" });
    });
  });
});
