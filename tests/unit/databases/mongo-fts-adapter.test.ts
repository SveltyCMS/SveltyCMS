/**
 * @file tests/unit/databases/mongo-fts-adapter.test.ts
 * @description Unit tests for MongoFtsAdapter: $text path, missing-text-index
 * regex fallback, escaped regex construction and real error propagation.
 *
 * ### Features:
 * - $text query uses `$search` (+ optional `$language`) and returns items/total
 * - "text index required" triggers escaped regex fallback over configured columns
 * - non-index failures propagate instead of returning an empty success
 */

import { describe, expect, it, vi } from "vitest";
import { MongoFtsAdapter } from "@src/databases/mongodb/fts-adapter";

function makeAdapter() {
  const findMany = vi.fn();
  const count = vi.fn();
  const adapter = {
    crud: { findMany, count },
  } as never;
  return { fts: new MongoFtsAdapter(adapter), findMany, count };
}

const MISSING_TEXT_INDEX = {
  success: false as const,
  message: "Failed to find documents in posts",
  error: {
    code: "FIND_MANY_ERROR",
    message: "Failed to find documents in posts",
    details: "text index required for $text query",
  },
};

describe("MongoFtsAdapter.search", () => {
  it("uses the $text path when the collection has a text index", async () => {
    const { fts, findMany, count } = makeAdapter();
    findMany.mockResolvedValue({
      success: true,
      data: [{ _id: "a", title: "Hello" }],
    });
    count.mockResolvedValue({ success: true, data: 7 });

    const res = await fts.search("posts", "hello", {
      limit: 10,
      offset: 5,
      tenantId: "t1",
      language: "german",
    });

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.total).toBe(7);
    expect(res.data.items).toHaveLength(1);
    expect(findMany).toHaveBeenCalledTimes(1);
    const [collection, filter, options] = findMany.mock.calls[0];
    expect(collection).toBe("posts");
    expect(filter).toEqual({
      $text: { $search: "hello", $language: "german" },
      tenantId: "t1",
    });
    expect(options).toMatchObject({ limit: 10, offset: 5, tenantId: "t1" });
  });

  it("falls back to an escaped regex query when the text index is missing", async () => {
    const { fts, findMany, count } = makeAdapter();
    findMany.mockImplementation(async (_collection: string, filter: Record<string, unknown>) => {
      if ("$text" in filter) return MISSING_TEXT_INDEX;
      return { success: true, data: [{ _id: "b", title: "a.b(c)" }] };
    });
    count.mockResolvedValue({ success: true, data: 3 });

    const res = await fts.search("posts", "a.b(c)", {
      columns: [
        { name: "title", weight: "A" },
        { name: "description", weight: "C" },
      ],
      tenantId: "t1",
    });

    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
    expect(res.data.total).toBe(3);
    expect(findMany).toHaveBeenCalledTimes(2);

    const secondFilter = findMany.mock.calls[1][1] as Record<string, unknown>;
    expect(secondFilter.$text).toBeUndefined();
    expect(secondFilter.tenantId).toBe("t1");
    expect(secondFilter.$or).toEqual([
      { title: { $regex: "a\\.b\\(c\\)", $options: "i" } },
      { description: { $regex: "a\\.b\\(c\\)", $options: "i" } },
    ]);
  });

  it("propagates real errors instead of returning an empty success", async () => {
    const { fts, findMany, count } = makeAdapter();
    const failure = {
      success: false as const,
      message: "Connection lost",
      error: { code: "FIND_MANY_ERROR", message: "Connection lost", details: "connection lost" },
    };
    findMany.mockResolvedValue(failure);
    count.mockResolvedValue({ success: true, data: 0 });

    const res = await fts.search("posts", "hello");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toBe("Connection lost");
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("propagates a regex-fallback failure after a missing text index", async () => {
    const { fts, findMany, count } = makeAdapter();
    const regexFailure = {
      success: false as const,
      message: "Regex failed",
      error: { code: "FIND_MANY_ERROR", message: "Regex failed", details: "driver error" },
    };
    findMany.mockResolvedValueOnce(MISSING_TEXT_INDEX).mockResolvedValueOnce(regexFailure);
    count.mockResolvedValue({ success: true, data: 0 });

    const res = await fts.search("posts", "hello");

    expect(res.success).toBe(false);
    expect(res.success ? "" : res.message).toBe("Regex failed");
  });
});
