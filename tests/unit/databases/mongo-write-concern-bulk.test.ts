/**
 * @file tests/unit/databases/mongo-write-concern-bulk.test.ts
 * @description Regression tests for MongoDB bulk write-concern normalization:
 * scalar/object hints must become `{ writeConcern: { w, j, wtimeout } }`
 * (driver 7.9 ignores the legacy top-level `w` bulk option).
 *
 * ### Features:
 * - insertMany / upsertMany / bulkUpdate emit exact `writeConcern` option shape
 * - env fallback normalizes to the same shape on raw updateMany
 * - no legacy `w` key leaks onto bulk options
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";
import type { BaseQueryOptions } from "@src/databases/db-interface";

const ID = "10000000-0000-7000-8000-000000000001";

function makeCrud(collectionOverrides: Record<string, unknown> = {}) {
  const bulkWrite = vi.fn().mockResolvedValue({ upsertedCount: 1, modifiedCount: 1 });
  const model = {
    modelName: "posts",
    bulkWrite,
    collection: { name: "posts", ...collectionOverrides },
    schema: { strict: true, paths: {}, indexes: () => [] },
  } as never;
  const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
  return { crud, bulkWrite };
}

describe("MongoCrudMethods bulk writeConcern normalization", () => {
  const originalEnv = process.env.MONGO_WRITE_CONCERN;

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.MONGO_WRITE_CONCERN;
    else process.env.MONGO_WRITE_CONCERN = originalEnv;
  });

  it("normalizes a scalar hint on insertMany into writeConcern.w", async () => {
    const { crud, bulkWrite } = makeCrud();
    const options: BaseQueryOptions = {
      bypassSafeQuery: true,
      ordered: true,
      hints: { mongo: { writeConcern: "majority" as const } },
    };

    const res = await crud.insertMany([{ title: "a" } as never], options);

    expect(res.success).toBe(true);
    expect(bulkWrite).toHaveBeenCalledTimes(1);
    const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
    expect(opts).toEqual({ ordered: true, writeConcern: { w: "majority" } });
    expect(opts).not.toHaveProperty("w");
  });

  it("preserves object hints (w, j, wtimeout) on upsertMany", async () => {
    const { crud, bulkWrite } = makeCrud();
    const options: BaseQueryOptions = {
      bypassSafeQuery: true,
      hints: { mongo: { writeConcern: { w: "majority", j: true, wtimeout: 50 } } },
    };

    const res = await crud.upsertMany(
      [{ query: { _id: ID } as never, data: { title: "a" } as never }],
      options,
    );

    expect(res.success).toBe(true);
    const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
    expect(opts).toEqual({
      ordered: false,
      writeConcern: { w: "majority", j: true, wtimeout: 50 },
    });
  });

  it("normalizes a numeric scalar hint on bulkUpdate", async () => {
    const { crud, bulkWrite } = makeCrud();
    const options: BaseQueryOptions = {
      bypassSafeQuery: true,
      hints: { mongo: { writeConcern: 1 } },
    };

    const res = await crud.bulkUpdate(
      [{ query: { _id: ID } as never, data: { title: "b" } as never }],
      options,
    );

    expect(res.success).toBe(true);
    const opts = bulkWrite.mock.calls[0][1] as Record<string, unknown>;
    expect(opts).toEqual({ ordered: false, writeConcern: { w: 1 } });
  });

  it("uses the same normalized shape for the env fallback on raw updateMany", async () => {
    process.env.MONGO_WRITE_CONCERN = "2";
    const rawUpdateMany = vi.fn().mockResolvedValue({ modifiedCount: 1 });
    const { crud } = makeCrud({ updateMany: rawUpdateMany });

    const res = await crud.updateMany(
      { status: "draft" } as never,
      { status: "published" } as never,
      { bypassSafeQuery: true, tenantId: "t1" as never },
    );

    expect(res.success).toBe(true);
    const rawOpts = rawUpdateMany.mock.calls[0][2] as Record<string, unknown>;
    expect(rawOpts).toEqual({ writeConcern: { w: 2 } });
  });
});
