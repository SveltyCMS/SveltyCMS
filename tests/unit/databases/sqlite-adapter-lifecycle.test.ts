/**
 * @file tests/unit/databases/sqlite-adapter-lifecycle.test.ts
 * @description SQLite adapter lifecycle, health-probe, and write-classification guards.
 *
 * ### Features:
 * - health probe runs `SELECT 1` without mutating connection PRAGMAs
 * - deep health adds `PRAGMA quick_check`
 * - disconnect runs `PRAGMA analysis_limit=400; PRAGMA optimize;` before close
 * - optimize is skipped for `:memory:`/readonly and errors never leak
 * - clearDatabase restores `PRAGMA foreign_keys=ON` when a drop/delete throws
 * - write-classification covers CTE DML, pragmas and maintenance commands
 */

import { describe, expect, it, vi } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import {
  isSqliteWriteStatement,
  type SQLiteClient,
  type SQLiteStatement,
} from "@src/databases/sqlite/adapter-core";

function createStatement(handler: (sqlText: string) => unknown): SQLiteStatement {
  return {
    all: () => [],
    get: () => handler("get"),
    run: () => ({ changes: 0 }),
  };
}

describe("SQLite health probe", () => {
  it("runs only SELECT 1 and never re-applies PRAGMAs", async () => {
    const execCalls: string[] = [];
    const queryCalls: string[] = [];
    const client: SQLiteClient = {
      prepare: () => createStatement(() => ({ 1: 1 })),
      query: (sqlText: string) => {
        queryCalls.push(sqlText);
        const stmt = createStatement(() =>
          sqlText === "PRAGMA quick_check" ? { quick_check: "ok" } : { 1: 1 },
        );
        return stmt;
      },
      exec: (cmd: string) => {
        execCalls.push(cmd);
      },
      close: vi.fn(),
    };
    const adapter = new SQLiteAdapter();
    (adapter as unknown as { _sqlite: SQLiteClient })._sqlite = client;

    const health = await adapter.getConnectionHealth();

    expect(health.success).toBe(true);
    if (!health.success) throw new Error(`expected healthy result: ${health.message}`);
    expect(health.data.healthy).toBe(true);
    expect(execCalls).toEqual([]);
    expect(queryCalls).toEqual(["SELECT 1"]);

    const deep = await adapter.getConnectionHealth({ deep: true });
    expect(deep.success).toBe(true);
    expect(execCalls).toEqual([]);
    expect(queryCalls).toEqual(["SELECT 1", "SELECT 1", "PRAGMA quick_check"]);
  });

  it("fails the deep check when quick_check is not ok", async () => {
    const client: SQLiteClient = {
      prepare: (sqlText: string) =>
        createStatement(() => (sqlText === "PRAGMA quick_check" ? { quick_check: "corrupt" } : {})),
      exec: vi.fn(),
      close: vi.fn(),
    };
    const adapter = new SQLiteAdapter();
    (adapter as unknown as { _sqlite: SQLiteClient })._sqlite = client;

    const deep = await adapter.getConnectionHealth({ deep: true });

    expect(deep.success).toBe(false);
    if (deep.success) throw new Error("expected deep health failure");
    expect(deep.message).toMatch(/quick_check failed: corrupt/);
  });
});

describe("SQLite disconnect stats", () => {
  function createDisconnectHarness(options: {
    dbPath: string | null;
    config: string | { connectionString?: string; readonly?: boolean };
    failOptimize?: boolean;
  }): {
    adapter: SQLiteAdapter;
    calls: string[];
    closeSpy: ReturnType<typeof vi.fn>;
  } {
    const calls: string[] = [];
    const closeSpy = vi.fn(() => {
      calls.push("close");
    });
    const client: SQLiteClient = {
      prepare: () => createStatement(() => undefined),
      exec: (cmd: string) => {
        calls.push(`exec:${cmd}`);
        if (options.failOptimize && cmd === "PRAGMA optimize") {
          throw new Error("optimize failed");
        }
      },
      close: closeSpy,
    };
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as {
      _sqlite: SQLiteClient | null;
      _resolvedDbPath: string | null;
      config: string | { connectionString?: string; readonly?: boolean };
    };
    internals._sqlite = client;
    internals._resolvedDbPath = options.dbPath;
    internals.config = options.config;
    return { adapter, calls, closeSpy };
  }

  it("runs analysis_limit + optimize before close on a writable file", async () => {
    const { adapter, calls, closeSpy } = createDisconnectHarness({
      dbPath: "config/test-database/sqlite-lifecycle.sqlite",
      config: "config/test-database/sqlite-lifecycle.sqlite",
    });

    const result = await adapter.disconnect();

    expect(result.success).toBe(true);
    expect(calls).toEqual(["exec:PRAGMA analysis_limit=400", "exec:PRAGMA optimize", "close"]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("skips optimize for :memory: and readonly connections", async () => {
    for (const harnessOptions of [
      { dbPath: ":memory:", config: ":memory:" },
      {
        dbPath: "config/test-database/sqlite-lifecycle-readonly.sqlite",
        config: {
          connectionString: "config/test-database/sqlite-lifecycle-readonly.sqlite",
          readonly: true,
        },
      },
    ]) {
      const { adapter, calls } = createDisconnectHarness(harnessOptions);
      const result = await adapter.disconnect();
      expect(result.success).toBe(true);
      expect(calls).toEqual(["close"]);
    }
  });

  it("does not leak an optimize failure and still closes the driver", async () => {
    const { adapter, calls, closeSpy } = createDisconnectHarness({
      dbPath: "config/test-database/sqlite-lifecycle-fail.sqlite",
      config: "config/test-database/sqlite-lifecycle-fail.sqlite",
      failOptimize: true,
    });

    const result = await adapter.disconnect();

    expect(result.success).toBe(true);
    expect(calls).toEqual(["exec:PRAGMA analysis_limit=400", "exec:PRAGMA optimize", "close"]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("SQLite clearDatabase foreign-key pragma", () => {
  it("restores foreign_keys=ON when dropping/deleting throws", async () => {
    const execCalls: string[] = [];
    const client: SQLiteClient = {
      prepare: () => ({
        all: () => [{ name: "collection_posts" }],
        get: () => undefined,
        run: () => ({ changes: 0 }),
      }),
      exec: (cmd: string) => {
        execCalls.push(cmd);
        if (cmd.startsWith("DROP TABLE")) throw new Error("drop failed");
      },
      close: vi.fn(),
    };
    const adapter = new SQLiteAdapter();
    const internals = adapter as unknown as {
      _sqlite: SQLiteClient | null;
      connected: boolean;
    };
    internals._sqlite = client;
    internals.connected = true;

    const result = await adapter.clearDatabase();

    expect(result.success).toBe(false);
    expect(execCalls).toEqual([
      "PRAGMA foreign_keys = OFF;",
      'DROP TABLE IF EXISTS "collection_posts"',
      "PRAGMA foreign_keys = ON;",
    ]);
  });
});

describe("isSqliteWriteStatement", () => {
  it("classifies CTE DML, pragmas and maintenance commands as writes", () => {
    const writes = [
      "INSERT INTO t VALUES (1)",
      "UPDATE t SET a = 1",
      "DELETE FROM t",
      "REPLACE INTO t VALUES (1)",
      "CREATE TABLE t (a)",
      "DROP TABLE t",
      "ALTER TABLE t ADD COLUMN b",
      "PRAGMA table_info(t)",
      "VACUUM",
      "ANALYZE",
      "REINDEX",
      "BEGIN IMMEDIATE",
      "COMMIT",
      "ROLLBACK",
      "SAVEPOINT s",
      "RELEASE s",
      "WITH cte AS (SELECT 1) INSERT INTO t SELECT * FROM cte",
      "with recursive cte(x) as (select 1) update t set a = 1",
      "WITH cte AS (SELECT 1) DELETE FROM t WHERE a IN (SELECT x FROM cte)",
      "WITH cte AS (SELECT 1) REPLACE INTO t SELECT * FROM cte",
    ];
    for (const sqlText of writes) {
      expect(isSqliteWriteStatement(sqlText), sqlText).toBe(true);
    }
  });

  it("keeps read-only SELECTs and read CTEs off the write path", () => {
    const reads = [
      "SELECT 1",
      "select * from content_nodes",
      "WITH cte AS (SELECT 1) SELECT * FROM cte",
      "EXPLAIN SELECT * FROM t",
    ];
    for (const sqlText of reads) {
      expect(isSqliteWriteStatement(sqlText), sqlText).toBe(false);
    }
  });
});
