/**
 * @file tests/unit/databases/mongo-batch-module-coverage.test.ts
 * @description Unit coverage for the MongoDB batch module: multi-tenant
 * execute() dispatch, tenant derivation, mixed-tenant rejection, and the
 * bulk* helpers including the crud.update fallback.
 *
 * Features:
 * - covers mixed-tenant rejection and batch tenant options threading
 * - covers insert/update/delete/upsert dispatch and error aggregation
 * - covers bulkInsert, bulkUpdate fallback, bulkDelete and bulkUpsert delegation
 */

import { describe, expect, it, vi } from "vitest";
import type {
  BaseEntity,
  BatchOperation,
  DatabaseId,
  EntityCreate,
  ISODateString,
} from "@src/databases/db-interface";
import { MongoBatchModule } from "@src/databases/mongodb/batch-module";

interface TestEntity extends BaseEntity {
  title: string;
}

const iso = "2026-01-01T00:00:00.000Z" as ISODateString;

describe("MongoBatchModule execute()", () => {
  it("dispatches every operation with the derived tenant and aggregates errors", async () => {
    const insert = vi.fn().mockResolvedValue({
      success: true,
      data: { _id: "new-1", title: "A", createdAt: iso, updatedAt: iso },
    });
    const update = vi.fn().mockResolvedValue({
      success: false,
      message: "update failed",
      error: { code: "UPDATE_FAILED", message: "update failed" },
    });
    const remove = vi.fn().mockResolvedValue({ success: true, data: undefined });
    const upsert = vi.fn().mockResolvedValue({
      success: true,
      data: { _id: "post-4", title: "C", createdAt: iso, updatedAt: iso },
    });
    const batch = new MongoBatchModule({
      crud: { insert, update, delete: remove, upsert },
    } as never);

    const ops: BatchOperation<TestEntity>[] = [
      {
        operation: "insert",
        collection: "posts",
        data: { title: "A", tenantId: "t1" as DatabaseId },
      },
      {
        operation: "update",
        collection: "posts",
        id: "post-2" as DatabaseId,
        data: { title: "B" },
        tenantId: "t1" as DatabaseId,
      },
      {
        operation: "delete",
        collection: "posts",
        query: { _id: "post-3" as DatabaseId, tenantId: "t1" as DatabaseId },
      },
      {
        operation: "upsert",
        collection: "posts",
        query: { _id: "post-4" as DatabaseId, tenantId: "t1" as DatabaseId },
        data: { title: "C" },
        tenantId: "t1" as DatabaseId,
      },
    ];

    const result = await batch.execute<TestEntity>(ops);

    expect(insert).toHaveBeenCalledWith(
      "posts",
      { title: "A", tenantId: "t1" },
      { tenantId: "t1" },
    );
    expect(update).toHaveBeenCalledWith("posts", "post-2", { title: "B" }, { tenantId: "t1" });
    expect(remove).toHaveBeenCalledWith("posts", "post-3", { tenantId: "t1" });
    expect(upsert).toHaveBeenCalledWith(
      "posts",
      { _id: "post-4", tenantId: "t1" },
      { title: "C" },
      { tenantId: "t1" },
    );

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.success).toBe(false);
      expect(result.data.totalProcessed).toBe(4);
      expect(result.data.results).toHaveLength(4);
      expect(result.data.errors).toEqual([{ code: "UPDATE_FAILED", message: "update failed" }]);
    }
  });

  it("rejects batches containing mixed tenantIds before touching crud", async () => {
    const insert = vi.fn();
    const batch = new MongoBatchModule({ crud: { insert } } as never);

    const result = await batch.execute<TestEntity>([
      {
        operation: "insert",
        collection: "posts",
        data: { title: "A" },
        tenantId: "t1" as DatabaseId,
      },
      {
        operation: "insert",
        collection: "posts",
        data: { title: "B", tenantId: "t2" as DatabaseId },
      },
    ]);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toEqual({
        code: "BATCH_MIXED_TENANTS",
        message:
          "[SECURITY] Batch contains mixed tenantIds: t1 vs t2. Cross-tenant coalescing rejected.",
      });
      expect(result.message).toContain("[SECURITY] Batch contains mixed tenantIds: t1 vs t2");
    }
    expect(insert).not.toHaveBeenCalled();
  });

  it("passes empty batch options when no operation carries a tenant", async () => {
    const insert = vi.fn().mockResolvedValue({
      success: true,
      data: { _id: "new-1", title: "no-tenant", createdAt: iso, updatedAt: iso },
    });
    const batch = new MongoBatchModule({ crud: { insert } } as never);

    const result = await batch.execute<TestEntity>([
      { operation: "insert", collection: "posts", data: { title: "no-tenant" } },
    ]);

    expect(insert).toHaveBeenCalledWith("posts", { title: "no-tenant" }, {});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.success).toBe(true);
      expect(result.data.totalProcessed).toBe(1);
      expect(result.data.errors).toEqual([]);
    }
  });
});

describe("MongoBatchModule bulk helpers", () => {
  it("bulkInsert delegates to crud.insertMany", async () => {
    const insertMany = vi.fn().mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "A", createdAt: iso, updatedAt: iso }],
    });
    const batch = new MongoBatchModule({ crud: { insertMany } } as never);
    const items: EntityCreate<TestEntity>[] = [{ title: "A" }];

    const result = await batch.bulkInsert<TestEntity>("posts", items, {
      tenantId: "t1" as DatabaseId,
    });

    expect(insertMany).toHaveBeenCalledWith("posts", items, { tenantId: "t1" });
    expect(result).toEqual({
      success: true,
      data: [{ _id: "1", title: "A", createdAt: iso, updatedAt: iso }],
    });
  });

  it("bulkUpdate falls back to crud.update per item when no model is available", async () => {
    const update = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        data: { _id: "1", title: "A", createdAt: iso, updatedAt: iso },
      })
      .mockResolvedValueOnce({
        success: false,
        message: "update failed",
        error: { code: "UPDATE_FAILED", message: "update failed" },
      });
    const batch = new MongoBatchModule({ crud: { update } } as never);

    const result = await batch.bulkUpdate<TestEntity>(
      "posts",
      [
        { id: "1" as DatabaseId, data: { title: "A" } },
        { id: "2" as DatabaseId, data: { title: "B" } },
      ],
      { tenantId: "t1" as DatabaseId },
    );

    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenNthCalledWith(1, "posts", "1", { title: "A" }, { tenantId: "t1" });
    expect(update).toHaveBeenNthCalledWith(2, "posts", "2", { title: "B" }, { tenantId: "t1" });
    expect(result).toEqual({ success: true, data: { modifiedCount: 1 } });
  });

  it("bulkDelete delegates to crud.deleteMany with the tenant-scoped id filter", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ success: true, data: { deletedCount: 2 } });
    const batch = new MongoBatchModule({ crud: { deleteMany } } as never);

    const result = await batch.bulkDelete("posts", ["1", "2"] as DatabaseId[], {
      tenantId: "t1" as DatabaseId,
    });

    expect(deleteMany).toHaveBeenCalledWith(
      "posts",
      { _id: { $in: ["1", "2"] }, tenantId: "t1" },
      { tenantId: "t1" },
    );
    expect(result).toEqual({ success: true, data: { deletedCount: 2 } });
  });

  it("bulkUpsert maps items to query/data pairs and delegates to crud.upsertMany", async () => {
    const upsertMany = vi.fn().mockResolvedValue({
      success: true,
      data: [{ _id: "1", title: "A", createdAt: iso, updatedAt: iso }],
    });
    const batch = new MongoBatchModule({ crud: { upsertMany } } as never);

    const result = await batch.bulkUpsert<TestEntity>(
      "posts",
      [{ id: "1" as DatabaseId, title: "A" }],
      { tenantId: "t1" as DatabaseId },
    );

    expect(upsertMany).toHaveBeenCalledWith(
      "posts",
      [
        {
          query: { _id: "1", tenantId: "t1" },
          data: { id: "1", title: "A" },
        },
      ],
      { tenantId: "t1" },
    );
    expect(result).toEqual({
      success: true,
      data: [{ _id: "1", title: "A", createdAt: iso, updatedAt: iso }],
    });
  });
});
