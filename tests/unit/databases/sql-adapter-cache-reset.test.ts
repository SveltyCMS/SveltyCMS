/**
 * @file tests/unit/databases/sql-adapter-cache-reset.test.ts
 * @description Verifies SqlAdapterCore.resetRuntimeCaches() clears all shared
 *   table/schema/column/statement runtime caches and that PostgreSQL, SQLite,
 *   and MariaDB adapters all invoke resetRuntimeCaches() during clearDatabase().
 *
 * Features:
 * - Direct cache-clear verification for tableRegistry, dynamicTables, modelRegistry,
 *   _provisionedTables, materializedColumns, _tableColumnsCache, _selectionCache,
 *   _registeredSchemas, preparedStatements, _lastTableRef, and clearStatementCaches()
 * - Adapter parity tests for PostgreSQLAdapter.clearDatabase()
 * - Adapter parity tests for SQLiteAdapter.clearDatabase() (regression guard for stale table/materialized caches)
 * - Adapter parity tests for MariaDBAdapter.clearDatabase() and disconnect() (regression guard for materializedColumns)
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";

interface InspectableSqlCaches {
  tableRegistry: Map<string, unknown>;
  dynamicTables: Map<string, unknown>;
  modelRegistry: Map<string, unknown>;
  _provisionedTables: Set<string>;
  materializedColumns: Map<string, Map<string, string>>;
  _tableColumnsCache: Map<unknown, Record<string, unknown>>;
  _selectionCache: Map<string, unknown>;
  _registeredSchemas: Set<string>;
  preparedStatements: Map<string, unknown>;
  _lastTableRef: { table: unknown; cols: Record<string, unknown> | null };
  clearStatementCaches: () => void;
  resetRuntimeCaches: () => void;
}

function asInspectable(adapter: unknown): InspectableSqlCaches {
  return adapter as InspectableSqlCaches;
}

function seedRuntimeCaches(adapter: unknown): void {
  const caches = asInspectable(adapter);
  const dummyTable = { name: "collection_posts" };
  caches.tableRegistry.set("posts", dummyTable);
  caches.dynamicTables.set("collection_posts", dummyTable);
  caches.modelRegistry.set("posts", { id: "posts" });
  caches._provisionedTables.add("collection_posts");
  caches.materializedColumns.set("posts", new Map([["views", "integer"]]));
  caches._tableColumnsCache.set(dummyTable, { _id: {} });
  caches._selectionCache.set("collection_posts", { _id: {} });
  caches._registeredSchemas.add("posts");
  caches.preparedStatements.set("stmt:1", {});
  caches._lastTableRef.table = dummyTable;
  caches._lastTableRef.cols = { _id: {} };
}

function expectAllRuntimeCachesCleared(adapter: unknown): void {
  const caches = asInspectable(adapter);
  expect(caches.tableRegistry.size).toBe(0);
  expect(caches.dynamicTables.size).toBe(0);
  expect(caches.modelRegistry.size).toBe(0);
  expect(caches._provisionedTables.size).toBe(0);
  expect(caches.materializedColumns.size).toBe(0);
  expect(caches._tableColumnsCache.size).toBe(0);
  expect(caches._selectionCache.size).toBe(0);
  expect(caches._registeredSchemas.size).toBe(0);
  expect(caches.preparedStatements.size).toBe(0);
  expect(caches._lastTableRef.table).toBeNull();
  expect(caches._lastTableRef.cols).toBeNull();
}

describe("SqlAdapterCore.resetRuntimeCaches parity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears all shared runtime table/schema/column/statement caches on resetRuntimeCaches()", () => {
    const adapter = new PostgreSQLAdapter();
    seedRuntimeCaches(adapter);
    const stmtSpy = vi.spyOn(adapter, "clearStatementCaches");

    asInspectable(adapter).resetRuntimeCaches();

    expectAllRuntimeCachesCleared(adapter);
    expect(stmtSpy).toHaveBeenCalledTimes(1);
  });

  it("invokes resetRuntimeCaches() and clears all 5+ caches during PostgreSQLAdapter.clearDatabase()", async () => {
    const mockSql = Object.assign(
      (_strings: TemplateStringsArray) => [
        { table_name: "auth_users" },
        { table_name: "collection_posts" },
      ],
      {
        begin: async (fn: (tx: { unsafe: (q: string) => Promise<unknown[]> }) => Promise<void>) => {
          await fn({ unsafe: vi.fn().mockResolvedValue([]) });
        },
      },
    );

    const adapter = new PostgreSQLAdapter();
    (adapter as unknown as { sql: unknown; connected: boolean }).sql = mockSql;
    (adapter as unknown as { connected: boolean }).connected = true;
    seedRuntimeCaches(adapter);

    const resetSpy = vi.spyOn(asInspectable(adapter), "resetRuntimeCaches");
    const res = await adapter.clearDatabase();

    expect(res.success).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expectAllRuntimeCachesCleared(adapter);
  });

  it("invokes resetRuntimeCaches() and clears all 5+ caches during SQLiteAdapter.clearDatabase()", async () => {
    const mockSqlite = {
      prepare: vi.fn().mockReturnValue({
        all: () => [{ name: "auth_users" }, { name: "collection_posts" }],
      }),
      exec: vi.fn(),
    };

    const adapter = new SQLiteAdapter();
    (adapter as unknown as { _sqlite: unknown; connected: boolean })._sqlite = mockSqlite;
    (adapter as unknown as { connected: boolean }).connected = true;
    seedRuntimeCaches(adapter);

    const resetSpy = vi.spyOn(asInspectable(adapter), "resetRuntimeCaches");
    const res = await adapter.clearDatabase();

    expect(res.success).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expectAllRuntimeCachesCleared(adapter);
  });

  it("invokes resetRuntimeCaches() and clears all 5+ caches during MariaDBAdapter.clearDatabase() and disconnect()", async () => {
    const query = vi.fn().mockImplementation(async (sqlText: string) => {
      if (sqlText === "SHOW TABLES") {
        return [[{ Tables_in_test: "auth_users" }, { Tables_in_test: "collection_posts" }]];
      }
      return [[]];
    });
    const release = vi.fn();
    const conn = { query, release };
    const end = vi.fn().mockResolvedValue(undefined);
    const mockPool = { getConnection: vi.fn().mockResolvedValue(conn), query, end };

    const adapter = new MariaDBAdapter();
    (adapter as unknown as { pool: unknown; connected: boolean }).pool = mockPool;
    (adapter as unknown as { connected: boolean }).connected = true;
    seedRuntimeCaches(adapter);

    const resetSpy = vi.spyOn(asInspectable(adapter), "resetRuntimeCaches");
    const clearRes = await adapter.clearDatabase();

    expect(clearRes.success).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expectAllRuntimeCachesCleared(adapter);

    // Also verify disconnect() routes through resetRuntimeCaches()
    seedRuntimeCaches(adapter);
    const disconnectRes = await adapter.disconnect();
    expect(disconnectRes.success).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(2);
    expectAllRuntimeCachesCleared(adapter);
  });
});
