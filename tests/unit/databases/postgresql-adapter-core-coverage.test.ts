/**
 * @file tests/unit/databases/postgresql-adapter-core-coverage.test.ts
 * @description Unit tests for the PostgreSQL adapter's `atomicIncrement` retry
 * and minimal-ack branches. The `executeWithRetry` helper retries transient
 * "too many clients" / SQLSTATE 53300 aborts, fails fast on non-retryable errors,
 * and gives up after five attempts.
 *
 * ### Features:
 * - transient pool-exhaustion aborts retry with bounded backoff and succeed
 * - non-retryable errors fail fast without a sleep
 * - five consecutive retryable aborts surface the last error
 * - `skipReturning` minimal-ack path uses the strip-RETURNING query
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    getTableName: (table: { __name: string }) => table.__name,
  };
});

async function makeAdapter(execute: ReturnType<typeof vi.fn>) {
  const { PostgreSQLAdapter } = await import("@src/databases/postgresql/postgres-adapter");
  const adapter = new PostgreSQLAdapter();

  Object.defineProperty(adapter, "raw", {
    value: { execute },
    configurable: true,
  });
  (adapter as unknown as { getTable: (c: string) => unknown }).getTable = (c: string) => ({
    __name: c,
  });
  (adapter as unknown as { getIdColumn: () => { name: string } }).getIdColumn = () => ({
    name: "_id",
  });
  (adapter as unknown as { getColumn: (t: unknown, name: string) => unknown }).getColumn = (
    _t: unknown,
    name: string,
  ) => (name === "data" || name === "views" ? {} : null);
  (adapter as unknown as { wrap: (fn: () => Promise<unknown>) => Promise<unknown> }).wrap = async (
    fn: () => Promise<unknown>,
  ) => {
    try {
      return { success: true, data: await fn() };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : String(err),
        error: { code: "ATOMIC_INCREMENT_FAILED", message: String(err) },
      };
    }
  };

  return adapter;
}

function poolExhaustedError(): Error & { code: string } {
  const err = new Error("remaining connection slots are reserved - too many clients") as Error & {
    code: string;
  };
  err.code = "53300";
  return err;
}

describe("PostgreSQL atomicIncrement retry", () => {
  it("retries a transient 53300 abort and returns the incremented row", async () => {
    let calls = 0;
    const execute = vi.fn(async (sql: string) => {
      calls++;
      if (calls === 1) throw poolExhaustedError();
      expect(sql).toContain("RETURNING");
      return [{ _id: "p1", views: 5, updatedAt: new Date("2026-12-20T12:00:00.000Z") }];
    });
    const adapter = await makeAdapter(execute);

    const res = await adapter.atomicIncrement("posts", "p1" as never, "views", 1);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.views).toBe(5);
    }
    expect(calls).toBe(2);
  });

  it("fails fast on a non-retryable error without sleeping", async () => {
    const execute = vi.fn(async () => {
      throw new Error('syntax error at or near "VIEWS"');
    });
    const adapter = await makeAdapter(execute);

    const res = await adapter.atomicIncrement("posts", "p1" as never, "views", 1);
    expect(res.success).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("surfaces the last error after exhausting the retry budget", async () => {
    const execute = vi.fn(async () => {
      throw poolExhaustedError();
    });
    const adapter = await makeAdapter(execute);

    const res = await adapter.atomicIncrement("posts", "p1" as never, "views", 1);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.message).toContain("too many clients");
    }
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it("uses the strip-RETURNING minimal-ack path for skipReturning", async () => {
    const seenSql: string[] = [];
    const execute = vi.fn(async (sql: string) => {
      seenSql.push(sql);
      expect(sql).not.toContain("RETURNING");
      return { count: 1 };
    });
    const adapter = await makeAdapter(execute);

    const res = await adapter.atomicIncrement("posts", "p1" as never, "views", 2, {
      skipReturning: true,
    } as never);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toEqual({ _id: "p1" });
    }
    expect(seenSql).toHaveLength(1);
  });
});
