/**
 * @file tests/unit/databases/mongo-upsert-one-rt.test.ts
 * @description Mongo upsert is one findOneAndUpdate (upsert:true) — not
 *   update-then-create. _id lives on the filter so $setOnInsert stays free of it
 *   (Mongoose 9 rejects `_id` in $setOnInsert).
 */

import { describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import type { DatabaseId } from "@src/content/types";

describe("MongoCrudMethods.upsert", () => {
  it("issues a single findOneAndUpdate with upsert:true and no _id in $setOnInsert", async () => {
    const exec = vi.fn().mockResolvedValue({
      _id: "10000000-0000-7000-8000-000000000001",
      title: "Hello",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const findOneAndUpdate = vi.fn().mockReturnValue({ lean: () => ({ exec }) });
    const create = vi.fn();
    const crud = new MongoCrudMethods(
      {
        findOneAndUpdate,
        create,
        collection: { name: "posts" },
        schema: { strict: false, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const res = await crud.upsert(
      { _id: "10000000-0000-7000-8000-000000000001" } as never,
      { title: "Hello" } as never,
      {
        tenantId: "tenant-1" as DatabaseId,
        bypassSafeQuery: true,
      },
    );

    expect(res.success).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update, options] = findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown>; $setOnInsert: Record<string, unknown> },
      Record<string, unknown>,
    ];
    expect(filter._id).toBe("10000000-0000-7000-8000-000000000001");
    expect(options.upsert).toBe(true);
    expect(update.$setOnInsert._id).toBeUndefined();
    expect(update.$setOnInsert.createdAt).toEqual(expect.any(String));
    expect(update.$set.title).toBe("Hello");
  });
});

describe("MongoCrudMethods.deleteMany & updateMany raw collection parity", () => {
  it("routes permanent deleteMany through raw collection.deleteMany with date coercion and scalar/object writeConcern", async () => {
    const rawDeleteMany = vi.fn().mockResolvedValue({ deletedCount: 2 });
    const modelDeleteMany = vi.fn();
    const crud = new MongoCrudMethods(
      {
        deleteMany: modelDeleteMany,
        collection: { name: "workflow_instances", deleteMany: rawDeleteMany },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const cutoff = new Date("2026-06-01T00:00:00.000Z");
    const res = await crud.deleteMany({ updatedAt: { $lt: cutoff } } as never, {
      permanent: true,
      tenantId: "tenant-1" as DatabaseId,
      hints: { mongo: { writeConcern: { w: "majority", j: true } } },
    });

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toEqual({ deletedCount: 2, matchedCount: 2 });
    }
    expect(modelDeleteMany).not.toHaveBeenCalled();
    expect(rawDeleteMany).toHaveBeenCalledTimes(1);
    const [filter, opts] = rawDeleteMany.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(filter.updatedAt).toEqual({ $lt: "2026-06-01T00:00:00.000Z" });
    expect(opts).toEqual({ writeConcern: { w: "majority", j: true } });
  });

  it("routes soft deleteMany through raw collection.updateMany preserving deletedAt/deletedBy and falls back cleanly on error", async () => {
    const rawUpdateMany = vi
      .fn()
      .mockResolvedValueOnce({ modifiedCount: 3, matchedCount: 3 })
      .mockRejectedValueOnce(new Error("raw driver unavailable"));
    const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
    const crud = new MongoCrudMethods(
      {
        updateMany: modelUpdateMany,
        collection: { name: "posts", updateMany: rawUpdateMany },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const first = await crud.deleteMany({ status: "draft" } as never, {
      tenantId: "tenant-1" as DatabaseId,
      userId: "user-42" as DatabaseId,
      hints: { mongo: { writeConcern: "majority" } },
    });
    expect(first.success).toBe(true);
    if (first.success) {
      expect(first.data).toEqual({ deletedCount: 3, matchedCount: 3 });
    }
    expect(modelUpdateMany).not.toHaveBeenCalled();
    const [, updateDoc, opts] = rawUpdateMany.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
      Record<string, unknown>,
    ];
    expect(updateDoc.$set.isDeleted).toBe(true);
    expect(updateDoc.$set.deletedBy).toBe("user-42");
    expect(updateDoc.$set.deletedAt).toEqual(expect.any(String));
    expect(opts).toEqual({ writeConcern: { w: "majority" } });

    const fallback = await crud.deleteMany({ status: "draft" } as never, {
      tenantId: "tenant-1" as DatabaseId,
      userId: "user-42" as DatabaseId,
    });
    expect(fallback.success).toBe(true);
    if (fallback.success) {
      expect(fallback.data).toEqual({ deletedCount: 1, matchedCount: 1 });
    }
    expect(modelUpdateMany).toHaveBeenCalledTimes(1);
    const [, , fallbackOpts] = modelUpdateMany.mock.calls[0] as [
      unknown,
      unknown,
      Record<string, unknown>,
    ];
    expect(fallbackOpts.strict).toBe(false);
  });
});
