/**
 * @file tests/unit/databases/sqlite-adapter-core-additional.test.ts
 * @description Additional coverage for SQLite adapter-core internals: dynamic
 * table integer columns, the full `atomicIncrement` write path (materialized
 * column + JSON blob + skipReturning), and deferred index-DDL lifecycle cleanup.
 *
 * ### Features:
 * - `createDynamicTableDefinition` emits integer columns for integer-typed fields
 * - `atomicIncrement` succeeds for a materialized numeric column, a JSON-blob
 *   field, and the minimal-ack `skipReturning` path on a real in-memory engine
 * - deferred index DDL runs when connected and is cleared by `disconnect`
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SQLite dynamic table integer columns", () => {
  it("materializes integer-typed dynamic columns", () => {
    const adapter = new SQLiteAdapter();
    const table = adapter.createDynamicTableDefinition(
      "dyn_int_cov",
      new Map([
        ["count", "integer"],
        ["enabled", "boolean"],
      ]),
    );
    const config = getTableConfig(table as never);

    expect(config.columns.some((c) => c.name === "count")).toBe(true);
    expect(config.columns.some((c) => c.name === "enabled")).toBe(true);
  });
});

describe("SQLite atomicIncrement", () => {
  it("increments a materialized column, a JSON-blob field, and supports skipReturning", async () => {
    const adapter = new SQLiteAdapter();
    const connected = await adapter.connect(":memory:");
    expect(connected.success).toBe(true);

    await adapter.createModel({
      _id: "cov_posts",
      name: "cov_posts",
      fields: [
        { db_fieldName: "views", widget: { Name: "Number" }, type: "number" },
        { db_fieldName: "title", widget: { Name: "Input" } },
      ],
    } as never);

    const inserted = await adapter.crud.insertMany(
      "cov_posts",
      [{ _id: "p1", title: "Hello" }] as never,
      { tenantId: "t1" as never },
    );
    expect(inserted.success).toBe(true);

    // Materialized numeric column (`views`) → fieldIsColumn path.
    const columnPath = await adapter.atomicIncrement("cov_posts", "p1" as never, "views", 1);
    expect(columnPath.success).toBe(true);
    if (columnPath.success) {
      expect(columnPath.data.views).toBe(1);
    }

    // JSON-blob field (`clicks` is not materialized) → useJson path.
    const jsonPath = await adapter.atomicIncrement("cov_posts", "p1" as never, "clicks", 1);
    expect(jsonPath.success).toBe(true);

    // Minimal-ack path without RETURNING.
    const skip = await adapter.atomicIncrement("cov_posts", "p1" as never, "views", 2, {
      skipReturning: true,
    } as never);
    expect(skip.success).toBe(true);
    if (skip.success) {
      expect(skip.data._id).toBe("p1");
    }

    await adapter.disconnect();
  });
});

describe("SQLite deferred index DDL lifecycle", () => {
  it("fires scheduled index DDL when connected and clears pending timers on disconnect", async () => {
    const adapter = new SQLiteAdapter();
    const connected = await adapter.connect(":memory:");
    expect(connected.success).toBe(true);

    const internals = adapter as unknown as {
      schedulePublishedListIndex: (
        tableName: string,
        column: string,
        direction: "asc" | "desc",
        withTenant: boolean,
        hasDeleted: boolean,
      ) => void;
      pendingIndexTimers: Set<ReturnType<typeof setTimeout>>;
    };

    vi.useFakeTimers();
    try {
      // Fire a scheduled index: covers deferIndexDdl body + timer callback.
      internals.schedulePublishedListIndex("posts", "views", "asc", false, false);
      expect(internals.pendingIndexTimers.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(internals.pendingIndexTimers.size).toBe(0);

      // Schedule another and disconnect before it fires: covers clearTimeout cleanup.
      internals.schedulePublishedListIndex("posts", "title", "desc", true, true);
      expect(internals.pendingIndexTimers.size).toBe(1);

      const result = await adapter.disconnect();
      expect(result.success).toBe(true);
      expect(internals.pendingIndexTimers.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
