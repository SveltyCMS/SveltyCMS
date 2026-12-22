/**
 * @file tests/unit/databases/sql-coalescer.test.ts
 * @description
 * Unit tests for SqlCoalescerManager.
 * Asserts insert/update coalescer caching, bounded LRU eviction (UPDATE_COALESCER_MAX),
 * and manager cleanup.
 */

import { describe, expect, it, vi } from "vitest";
import {
  SqlCoalescerManager,
  UPDATE_COALESCER_MAX,
  type SqlCoalescerContext,
} from "@src/databases/core/sql-coalescer";

function createMockContext(): SqlCoalescerContext {
  return {
    insertCoalesceWindowMs: 0,
    updateCoalesceWindowMs: 0,
    persistTimestampsAsDate: true,
    convertDatesOptions: {},
    insertReturnsRows: true,
    getTable: vi.fn().mockReturnValue({ _: { name: "test_coll" } }),
    getDrizzleInstance: vi.fn().mockReturnValue({}),
    rawInsertManyReturning: vi.fn().mockResolvedValue([{ _id: "1", title: "Item 1" }]),
    rawUpdateManyReturning: vi.fn().mockResolvedValue([{ _id: "1", title: "Updated" }]),
  };
}

describe("SqlCoalescerManager", () => {
  it("creates and caches insert coalescers per collection", () => {
    const ctx = createMockContext();
    const manager = new SqlCoalescerManager(ctx);

    const c1 = manager.getInsertCoalescer("articles");
    const c2 = manager.getInsertCoalescer("articles");
    const c3 = manager.getInsertCoalescer("posts");

    expect(c1).toBe(c2);
    expect(c1).not.toBe(c3);
  });

  it("bounds the update coalescers cache at UPDATE_COALESCER_MAX with FIFO eviction", () => {
    const ctx = createMockContext();
    const manager = new SqlCoalescerManager(ctx);
    const instances = new Map<string, unknown>();

    for (let i = 0; i < UPDATE_COALESCER_MAX + 10; i++) {
      const key = `key-${i}`;
      instances.set(key, manager.getUpdateCoalescer(key, "articles"));
    }

    const cache = (manager as unknown as { _updateCoalescers?: Map<string, unknown> })
      ._updateCoalescers;
    expect(cache?.size).toBe(UPDATE_COALESCER_MAX);
    expect(cache?.has("key-0")).toBe(false);
    expect(cache?.has(`key-${UPDATE_COALESCER_MAX + 9}`)).toBe(true);
    expect(manager.getUpdateCoalescer(`key-${UPDATE_COALESCER_MAX + 9}`, "articles")).toBe(
      instances.get(`key-${UPDATE_COALESCER_MAX + 9}`),
    );
    expect(manager.getUpdateCoalescer("key-0", "articles")).not.toBe(instances.get("key-0"));
  });

  it("clears cached coalescers on clear()", () => {
    const ctx = createMockContext();
    const manager = new SqlCoalescerManager(ctx);

    const c1 = manager.getInsertCoalescer("articles");
    manager.clear();
    const c2 = manager.getInsertCoalescer("articles");
    expect(c1).not.toBe(c2);
  });
});
