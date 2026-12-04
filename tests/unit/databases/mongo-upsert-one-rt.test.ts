/**
 * @file tests/unit/databases/mongo-upsert-one-rt.test.ts
 * @description Contract tests for MongoCrudMethods single-round-trip upsert and
 *   unified `withNativeCollection` raw-collection fast path + logged Mongoose fallback.
 *
 * Features:
 * - Single-round-trip `upsert` via `findOneAndUpdate` (`upsert: true`, no `_id` in `$setOnInsert`)
 * - Raw native collection execution with ISO date coercion and scalar/object `writeConcern`
 * - Logged Mongoose fallback (`logger.debug`) across permanent delete, soft delete, single delete, and updateMany
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import type { DatabaseId } from "@src/content/types";
import { logger } from "@utils/logger";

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

describe("MongoCrudMethods.withNativeCollection raw success & logged fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs and falls back to model.deleteMany on permanent deleteMany driver error", async () => {
    const driverErr = new Error("raw deleteMany failed");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const rawDeleteMany = vi.fn().mockRejectedValue(driverErr);
    const modelDeleteMany = vi.fn().mockResolvedValue({ deletedCount: 4 });
    const crud = new MongoCrudMethods(
      {
        deleteMany: modelDeleteMany,
        collection: { name: "posts", deleteMany: rawDeleteMany },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const res = await crud.deleteMany({ status: "archived" } as never, {
      permanent: true,
      tenantId: "tenant-1" as DatabaseId,
      hints: { mongo: { writeConcern: 1 } },
    });

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toEqual({ deletedCount: 4, matchedCount: 4 });
    }
    expect(rawDeleteMany).toHaveBeenCalledTimes(1);
    expect(modelDeleteMany).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(
      "[MongoCrud] raw deleteMany fell back to Mongoose model:",
      driverErr,
    );
  });

  it("logs and falls back to model.updateMany with strict:false on soft deleteMany driver error", async () => {
    const driverErr = new Error("raw soft deleteMany failed");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const rawUpdateMany = vi.fn().mockRejectedValue(driverErr);
    const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 2, matchedCount: 3 });
    const crud = new MongoCrudMethods(
      {
        updateMany: modelUpdateMany,
        collection: { name: "posts", updateMany: rawUpdateMany },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const res = await crud.deleteMany({ status: "draft" } as never, {
      tenantId: "tenant-1" as DatabaseId,
      userId: "user-9" as DatabaseId,
    });

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toEqual({ deletedCount: 2, matchedCount: 3 });
    }
    expect(modelUpdateMany).toHaveBeenCalledTimes(1);
    const [, , opts] = modelUpdateMany.mock.calls[0] as [unknown, unknown, Record<string, unknown>];
    expect(opts.strict).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(
      "[MongoCrud] raw soft deleteMany fell back to Mongoose model:",
      driverErr,
    );
  });

  it("handles raw success and logged fallback for single permanent delete", async () => {
    const driverErr = new Error("raw deleteOne failed");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const rawDeleteOne = vi
      .fn()
      .mockResolvedValueOnce({ deletedCount: 1 })
      .mockRejectedValueOnce(driverErr);
    const modelDeleteOne = vi.fn().mockResolvedValue({ deletedCount: 1 });
    const crud = new MongoCrudMethods(
      {
        modelName: "posts",
        deleteOne: modelDeleteOne,
        collection: { name: "posts", deleteOne: rawDeleteOne },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const ok = await crud.delete("entry-1" as DatabaseId, {
      permanent: true,
      tenantId: "tenant-1" as DatabaseId,
      hints: { mongo: { writeConcern: "majority" } },
    });
    expect(ok.success).toBe(true);
    expect(modelDeleteOne).not.toHaveBeenCalled();
    expect(rawDeleteOne.mock.calls[0]?.[1]).toEqual({ writeConcern: { w: "majority" } });

    const fallback = await crud.delete("entry-2" as DatabaseId, {
      permanent: true,
      tenantId: "tenant-1" as DatabaseId,
      hints: { mongo: { writeConcern: "majority" } },
    });
    expect(fallback.success).toBe(true);
    expect(modelDeleteOne).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(
      "[MongoCrud] raw deleteOne fell back to Mongoose model:",
      driverErr,
    );
  });

  it("handles raw success and logged fallback for single soft delete", async () => {
    const driverErr = new Error("raw updateOne failed");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const rawFindOne = vi.fn().mockResolvedValue({ _id: "entry-1", slug: "hello" });
    const rawUpdateOne = vi
      .fn()
      .mockResolvedValueOnce({ modifiedCount: 1 })
      .mockRejectedValueOnce(driverErr);
    const modelFindOne = vi.fn();
    const modelUpdateOne = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const crud = new MongoCrudMethods(
      {
        modelName: "posts",
        findOne: modelFindOne,
        updateOne: modelUpdateOne,
        collection: { name: "posts", findOne: rawFindOne, updateOne: rawUpdateOne },
        schema: {
          strict: true,
          paths: { slug: { _userProvidedOptions: { unique: true } } },
          indexes: () => [],
        },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const ok = await crud.delete("entry-1" as DatabaseId, {
      tenantId: "tenant-1" as DatabaseId,
      userId: "user-7" as DatabaseId,
      hints: { mongo: { writeConcern: { w: "majority", j: true } } },
    });
    expect(ok.success).toBe(true);
    expect(modelUpdateOne).not.toHaveBeenCalled();
    const [, rawSet, rawOpts] = rawUpdateOne.mock.calls[0] as [
      unknown,
      { $set: Record<string, unknown> },
      Record<string, unknown>,
    ];
    expect(rawSet.$set.isDeleted).toBe(true);
    expect(rawSet.$set.deletedBy).toBe("user-7");
    expect(String(rawSet.$set.slug)).toMatch(/^hello_DELETED_\d+$/);
    expect(rawOpts).toEqual({ writeConcern: { w: "majority", j: true } });

    const fallback = await crud.delete("entry-1" as DatabaseId, {
      tenantId: "tenant-1" as DatabaseId,
      userId: "user-7" as DatabaseId,
    });
    expect(fallback.success).toBe(true);
    expect(modelUpdateOne).toHaveBeenCalledTimes(1);
    const [, , modelOpts] = modelUpdateOne.mock.calls[0] as [
      unknown,
      unknown,
      Record<string, unknown>,
    ];
    expect(modelOpts.strict).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(
      "[MongoCrud] raw soft delete fell back to Mongoose model:",
      driverErr,
    );
  });

  it("handles raw success and logged fallback for updateMany", async () => {
    const driverErr = new Error("raw updateMany failed");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const rawUpdateMany = vi
      .fn()
      .mockResolvedValueOnce({ modifiedCount: 5 })
      .mockRejectedValueOnce(driverErr);
    const modelUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 2 });
    const crud = new MongoCrudMethods(
      {
        updateMany: modelUpdateMany,
        collection: { name: "posts", updateMany: rawUpdateMany },
        schema: { strict: true, paths: {} },
      } as never,
      { mapQuery: (q: unknown) => q },
    );

    const cutoff = new Date("2026-07-01T00:00:00.000Z");
    const ok = await crud.updateMany(
      { updatedAt: { $lt: cutoff } } as never,
      { status: "published" } as never,
      {
        tenantId: "tenant-1" as DatabaseId,
        hints: { mongo: { writeConcern: 1 } },
      },
    );
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data).toEqual({ modifiedCount: 5 });
    }
    expect(modelUpdateMany).not.toHaveBeenCalled();
    const [rawFilter, , rawOpts] = rawUpdateMany.mock.calls[0] as [
      Record<string, unknown>,
      unknown,
      Record<string, unknown>,
    ];
    expect(rawFilter.updatedAt).toEqual({
      $lt: "2026-07-01T00:00:00.000Z",
    });
    expect(rawOpts).toEqual({ writeConcern: { w: 1 } });

    const fallback = await crud.updateMany(
      { status: "draft" } as never,
      { status: "published" } as never,
      { tenantId: "tenant-1" as DatabaseId },
    );
    expect(fallback.success).toBe(true);
    if (fallback.success) {
      expect(fallback.data).toEqual({ modifiedCount: 2 });
    }
    expect(modelUpdateMany).toHaveBeenCalledTimes(1);
    const [, , fallbackOpts] = modelUpdateMany.mock.calls[0] as [
      unknown,
      unknown,
      Record<string, unknown>,
    ];
    expect(fallbackOpts.strict).toBe(false);
    expect(fallbackOpts.cloneUpdate).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(
      "[MongoCrud] raw updateMany fell back to Mongoose model:",
      driverErr,
    );
  });
});
