/**
 * @file tests/unit/databases/postgresql-repack.test.ts
 * @description Unit tests for PostgreSQL online table maintenance (`repackTable`):
 * documented REPACK→VACUUM fallback conditions, non-fallback error surfacing, and
 * avoiding pooled-session `statement_timeout` mutation.
 *
 * Features:
 * - Falls back to VACUUM (ANALYZE) only for missing PK/REPLICA IDENTITY or unsupported feature
 * - Surfaces privilege, syntax, lock, and timeout failures with mode in the error
 * - Reports fallback failure mode explicitly
 * - Never issues session-scoped SET statement_timeout on the pooled connection
 */

import { describe, expect, it, vi } from "vitest";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";
import { isRepackFallbackError } from "@src/databases/postgresql/postgres-adapter";

interface MockSqlClient {
  unsafe: ReturnType<typeof vi.fn>;
}

function makeAdapter(unsafeImpl: (sqlText: string) => Promise<unknown>): {
  adapter: PostgreSQLAdapter;
  sql: MockSqlClient;
  executed: string[];
} {
  const executed: string[] = [];
  const sql: MockSqlClient = {
    unsafe: vi.fn(async (sqlText: string) => {
      executed.push(sqlText);
      return await unsafeImpl(sqlText);
    }),
  };
  const adapter = new PostgreSQLAdapter();
  const internals = adapter as unknown as {
    sql: MockSqlClient | null;
    connected: boolean;
    _serverVersionNum: number;
  };
  internals.sql = sql;
  internals.connected = true;
  internals._serverVersionNum = 190000;
  return { adapter, sql, executed };
}

describe("isRepackFallbackError", () => {
  it("accepts documented missing-key / replica-identity and unsupported errors", () => {
    expect(isRepackFallbackError({ code: "0A000", message: "feature not supported" })).toBe(true);
    expect(
      isRepackFallbackError({
        code: "55000",
        message: 'table "collection_Articles" does not have a primary key',
      }),
    ).toBe(true);
    expect(
      isRepackFallbackError(
        new Error("REPACK CONCURRENTLY requires a primary key or replica identity"),
      ),
    ).toBe(true);
  });

  it("rejects privilege, syntax, lock, and unrelated errors", () => {
    expect(isRepackFallbackError({ code: "42501", message: "permission denied" })).toBe(false);
    expect(isRepackFallbackError({ code: "42601", message: "syntax error near REPACK" })).toBe(
      false,
    );
    expect(isRepackFallbackError({ code: "55P03", message: "could not obtain lock" })).toBe(false);
    expect(isRepackFallbackError(new Error("connection terminated"))).toBe(false);
    expect(isRepackFallbackError(null)).toBe(false);
  });
});

describe("PostgreSQLAdapter.repackTable fallback and pooling safety", () => {
  it("falls back to VACUUM (ANALYZE) when REPACK lacks a primary key or replica identity", async () => {
    const repackErr = Object.assign(
      new Error('table "collection_Articles" does not have a primary key or replica identity'),
      { code: "55000" },
    );
    const { adapter, executed } = makeAdapter(async (sqlText) => {
      if (sqlText.startsWith("REPACK")) throw repackErr;
      return [];
    });

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(true);
    if (!result.success) throw new Error("Expected repack fallback to succeed");
    expect(result.data).toEqual({
      table: "collection_Articles",
      mode: "vacuum-analyze",
      sql: 'VACUUM (ANALYZE) "collection_Articles"',
    });
    expect(executed).toEqual([
      'REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"',
      'VACUUM (ANALYZE) "collection_Articles"',
    ]);
    expect(executed).not.toContain("SET statement_timeout = 0");
  });

  it("falls back when REPACK is unsupported on the table (SQLSTATE 0A000)", async () => {
    const { adapter, executed } = makeAdapter(async (sqlText) => {
      if (sqlText.startsWith("REPACK")) {
        throw Object.assign(new Error("REPACK CONCURRENTLY is not supported"), {
          code: "0A000",
        });
      }
      return [];
    });

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(true);
    expect(executed).toHaveLength(2);
    expect(executed[1]).toBe('VACUUM (ANALYZE) "collection_Articles"');
  });

  it.each([
    ["42501", "permission denied for table collection_Articles"],
    ["42601", 'syntax error at or near "REPACK"'],
    ["55P03", "could not obtain lock on relation"],
    ["57014", "canceling statement due to statement timeout"],
  ])("surfaces %s (%s) instead of downgrading to VACUUM", async (code, message) => {
    const failure = Object.assign(new Error(message), { code });
    const { adapter, executed } = makeAdapter(async (sqlText) => {
      if (sqlText.startsWith("REPACK")) throw failure;
      return [];
    });

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected repackTable to fail");
    expect(result.message).toContain('mode "repack"');
    expect(result.message).toContain(message);
    expect(executed).toEqual(['REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"']);
  });

  it("surfaces a fallback VACUUM failure in vacuum-analyze mode", async () => {
    const { adapter, executed } = makeAdapter(async (sqlText) => {
      if (sqlText.startsWith("REPACK")) {
        throw Object.assign(new Error("REPACK requires a primary key"), { code: "55000" });
      }
      throw Object.assign(new Error("permission denied for table"), { code: "42501" });
    });

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected fallback failure to surface");
    expect(result.message).toContain('mode "vacuum-analyze"');
    expect(result.message).toContain("permission denied for table");
    expect(executed).toEqual([
      'REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"',
      'VACUUM (ANALYZE) "collection_Articles"',
    ]);
  });

  it("does not issue session SET statement_timeout on the pooled connection", async () => {
    const { adapter, executed } = makeAdapter(async () => []);

    const result = await adapter.repackTable("collection_Articles");

    expect(result.success).toBe(true);
    expect(executed).toEqual(['REPACK (CONCURRENTLY, ANALYZE) "collection_Articles"']);
  });
});
