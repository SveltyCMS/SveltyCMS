/**
 * @file tests/unit/databases/mongo-stream-many.test.ts
 * @description Regression test for MongoCrudMethods.streamMany using the raw
 * driver cursor with batchSize / allowDiskUse / maxTimeMS options.
 *
 * ### Features:
 * - raw collection.find receives allowDiskUse (default true), batchSize, maxTimeMS, sort and limit
 * - streams documents without invoking the Mongoose cursor fallback
 */

import { describe, expect, it, vi } from "vitest";
import { MongoCrudMethods } from "@src/databases/mongodb/crud-methods";

describe("MongoCrudMethods.streamMany raw cursor options", () => {
  it("passes allowDiskUse, batchSize and maxTimeMS to collection.find", async () => {
    const rows = [{ _id: "a" }, { _id: "b" }];
    const find = vi.fn((_filter: Record<string, unknown>, _options?: Record<string, unknown>) => ({
      async *[Symbol.asyncIterator]() {
        for (const row of rows) yield row;
      },
    }));
    const model = {
      modelName: "posts",
      collection: { name: "posts", find },
      find: vi.fn(),
      schema: { strict: false, paths: {}, path: () => undefined, indexes: () => [] },
    } as never;

    const crud = new MongoCrudMethods<never>(model, { mapQuery: (q: unknown) => q });
    const res = await crud.streamMany(
      { status: "published" } as never,
      {
        bypassSafeQuery: true,
        limit: 5,
        sort: { createdAt: -1 },
        hints: { batchSize: 250, maxExecutionTime: 1500 },
      } as never,
    );

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    const streamed: unknown[] = [];
    for await (const row of res.data) streamed.push(row);

    expect(streamed).toEqual(rows);
    expect(find).toHaveBeenCalledTimes(1);
    const [filter, options] = find.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(filter).toEqual({ status: "published" });
    expect(options).toEqual({
      allowDiskUse: true,
      sort: { createdAt: -1 },
      limit: 5,
      batchSize: 250,
      maxTimeMS: 1500,
    });
    expect((model as unknown as { find: ReturnType<typeof vi.fn> }).find).not.toHaveBeenCalled();
  });
});
