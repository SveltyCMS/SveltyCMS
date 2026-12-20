/**
 * @file tests/unit/databases/sql-atomic-increment.test.ts
 * @description Unit tests for the shared cross-dialect `executeSqlAtomicIncrement()`
 * helper covering identifier validation, amount validation, tenant scoping,
 * `skipReturning`, fallback read-back, and date normalization.
 *
 * Features:
 * - Rejects unsafe table, ID column, and field identifiers on postgres, sqlite, and mysql
 * - Rejects non-finite increment amounts before invoking dialect hooks
 * - Verifies `skipReturning: true` minimal ack and 0-row error wording
 * - Verifies `execReturning` → `execUpdateAndSelect` fallback and ISO date normalization
 * - Verifies `tenantParamIndex` wiring for positional PostgreSQL placeholders
 */

import { describe, expect, it, vi } from "vitest";
import type { DatabaseId } from "@src/content/types";
import type { BaseQueryOptions, DatabaseResult } from "@src/databases/db-interface";
import {
  executeSqlAtomicIncrement,
  type SqlAtomicIncrementContext,
  type SqlAtomicIncrementPlan,
} from "@src/databases/core/sql-atomic-increment";

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    getTableName: (table: { __name: string }) => table.__name,
  };
});

function makeContext(
  overrides: Partial<SqlAtomicIncrementContext> = {},
): SqlAtomicIncrementContext {
  return {
    dialect: "sqlite",
    getTable: () => ({ __name: "posts" }),
    getIdColumn: () => ({ name: "_id" }),
    getColumn: (_t, name) => (name === "data" ? {} : null),
    wrap: async <T>(fn: () => Promise<T>): Promise<DatabaseResult<T>> => {
      try {
        return { success: true, data: await fn() };
      } catch (err) {
        return {
          success: false,
          message: err instanceof Error ? err.message : String(err),
          error: { code: "ATOMIC_INCREMENT_FAILED", message: String(err) },
        };
      }
    },
    execSkipReturning: vi.fn(async () => 1),
    execReturning: vi.fn(async () => ({
      _id: "doc-1",
      updatedAt: new Date("2026-12-20T12:00:00.000Z"),
    })),
    ...overrides,
  };
}

describe("executeSqlAtomicIncrement", () => {
  it.each(["postgres", "sqlite", "mysql"] as const)(
    "rejects unsafe table, id column, and field identifiers on %s",
    async (dialect) => {
      const execReturning = vi.fn(async () => ({ _id: "doc-1" }));
      const execSkipReturning = vi.fn(async () => 1);

      const badTable = makeContext({
        dialect,
        getTable: () => ({ __name: 'posts"; DROP TABLE users;--' }),
        execReturning,
        execSkipReturning,
      });
      expect(
        (await executeSqlAtomicIncrement(badTable, "posts", "doc-1" as DatabaseId, "views", 1))
          .success,
      ).toBe(false);

      const badIdCol = makeContext({
        dialect,
        getIdColumn: () => ({ name: "_id OR 1=1" }),
        execReturning,
        execSkipReturning,
      });
      expect(
        (await executeSqlAtomicIncrement(badIdCol, "posts", "doc-1" as DatabaseId, "views", 1))
          .success,
      ).toBe(false);

      const badField = makeContext({
        dialect,
        execReturning,
        execSkipReturning,
      });
      expect(
        (
          await executeSqlAtomicIncrement(
            badField,
            "posts",
            "doc-1" as DatabaseId,
            "views; DROP TABLE posts",
            1,
          )
        ).success,
      ).toBe(false);

      expect(execReturning).not.toHaveBeenCalled();
      expect(execSkipReturning).not.toHaveBeenCalled();
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-finite increment amount %s",
    async (amount) => {
      const execReturning = vi.fn(async () => ({ _id: "doc-1" }));
      const ctx = makeContext({ execReturning });
      const res = await executeSqlAtomicIncrement(
        ctx,
        "posts",
        "doc-1" as DatabaseId,
        "views",
        amount,
      );
      expect(res.success).toBe(false);
      expect(execReturning).not.toHaveBeenCalled();
    },
  );

  it("returns minimal ack on skipReturning and fails cleanly when 0 rows updated", async () => {
    const execSkipReturning = vi.fn(async () => 1);
    const execReturning = vi.fn(async () => ({ _id: "doc-1" }));
    const ctx = makeContext({ execSkipReturning, execReturning });

    const ok = await executeSqlAtomicIncrement(ctx, "posts", "doc-1" as DatabaseId, "views", 2, {
      skipReturning: true,
    } satisfies BaseQueryOptions);
    expect(ok).toEqual({ success: true, data: { _id: "doc-1" } });
    expect(execReturning).not.toHaveBeenCalled();

    execSkipReturning.mockResolvedValueOnce(0);
    const missing = await executeSqlAtomicIncrement(
      ctx,
      "posts",
      "doc-404" as DatabaseId,
      "views",
      1,
      { skipReturning: true },
    );
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(missing.message).toBe("Entry not found after increment: doc-404");
    }
  });

  it("passes dialect tenant SQL with computed PostgreSQL param index", async () => {
    const seenPlans: SqlAtomicIncrementPlan[] = [];
    const ctx = makeContext({
      dialect: "postgres",
      tenantParamIndex: (fieldIsColumn, hasDataCol) => (fieldIsColumn ? 4 : hasDataCol ? 5 : 4),
      execReturning: async (plan) => {
        seenPlans.push(plan);
        return { _id: plan.idStr, updatedAt: new Date("2026-12-20T12:00:00.000Z") };
      },
    });

    const res = await executeSqlAtomicIncrement(ctx, "posts", "doc-9" as DatabaseId, "views", 3, {
      tenantId: "tenant-a" as DatabaseId,
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.updatedAt).toBe("2026-12-20T12:00:00.000Z");
    }
    expect(seenPlans[0]?.tenantSql).toContain("$5");
    expect(seenPlans[0]?.tenantParams).toEqual(["tenant-a"]);
  });

  it("falls back to execUpdateAndSelect and normalizes returned rows", async () => {
    const execUpdateAndSelect = vi.fn<() => Promise<Record<string, unknown> | null>>(async () => ({
      _id: "doc-2",
      updatedAt: new Date("2026-12-20T15:30:00.000Z"),
    }));
    const ctx = makeContext({
      dialect: "mysql",
      mariaDoubleParseJson: true,
      execReturning: vi.fn(async () => null),
      execUpdateAndSelect,
    });

    const res = await executeSqlAtomicIncrement(ctx, "posts", "doc-2" as DatabaseId, "views", 1);
    expect(execUpdateAndSelect).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.updatedAt).toBe("2026-12-20T15:30:00.000Z");
    }

    execUpdateAndSelect.mockResolvedValueOnce(null);
    const missing = await executeSqlAtomicIncrement(
      ctx,
      "posts",
      "doc-missing" as DatabaseId,
      "views",
      1,
    );
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(missing.message).toBe("Entry not found after increment: doc-missing");
    }
  });
});
