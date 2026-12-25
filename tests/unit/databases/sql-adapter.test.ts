/**
 * @file tests/unit/databases/sql-adapter.test.ts
 * @description Unit tests for SQL adapter shared helpers, SqlAdapterCore behavior,
 * and runtime cache resets across the PostgreSQL, SQLite, and MariaDB adapters.
 *
 * Features:
 * - SQL adapter cache reset coverage for every relational adapter
 * - SqlAdapterCore shared helper behavior (mapping, projections, sorting, parameters)
 * - SQL adapter helper utilities (escapes, identifiers, limit/offset, ordering)
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgreSQLAdapter } from "@src/databases/postgresql/postgres-adapter";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { MariaDBAdapter } from "@src/databases/mariadb/mariadb-adapter";
import { sql, type Column, type SQL } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  areSqlValuesEqual,
  boundedSqlIndexName,
  collectRowColumnUnion,
  getSqlErrorMessage,
  listIndexRequest,
  MAX_LAZY_INDEXES,
  RESERVED_DYNAMIC_COLUMNS,
  RESERVED_DYNAMIC_COLUMNS_EXTENDED,
  SAFE_SQL_FIELD_RE,
  SqlAdapterCore,
  stripUndefinedEntries,
  type ListIndexRequest,
  type SqlModelSchemaInput,
  type SqlRawClient,
} from "@src/databases/core/sql-adapter-core";
import {
  MARIADB_DIALECT,
  POSTGRES_DIALECT,
  SQLITE_DIALECT,
  type SqlDialect,
} from "@src/databases/core/sql-query-builder";
import type {
  BaseQueryOptions,
  DatabaseCapabilities,
  DatabaseId,
  DatabaseResult,
  DatabaseTransaction,
} from "@src/databases/db-interface";
import {
  buildDynamicColumnAdditions,
  buildJsonDataReadSql,
  buildMariaDbJsonPath,
  buildMultiRowValuesSql,
  buildPostgresJsonPath,
  computeRowChunkSize,
  jsonPathSegments,
  quoteSqlIdentifier,
  quoteSqlIdentifierList,
} from "@src/databases/shared/sql-adapter-helpers";

describe("sql-adapter-cache-reset", () => {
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
          begin: async (
            fn: (tx: { unsafe: (q: string) => Promise<unknown[]> }) => Promise<void>,
          ) => {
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
});

describe("sql-adapter-core-shared-helpers", () => {
  const articlesTable = sqliteTable("collection_articles", {
    _id: text("_id").primaryKey(),
    tenantId: text("tenantId"),
    status: text("status"),
    views: integer("views"),
    updatedAt: integer("updatedAt", { mode: "timestamp_ms" }),
    data: text("data"),
  });

  const legacyIdTable = sqliteTable("legacy_items", {
    id: text("id").primaryKey(),
    title: text("title"),
  });

  const noPkTable = sqliteTable("ephemeral_logs", {
    message: text("message"),
  });

  class ProbeSqlAdapter extends SqlAdapterCore {
    public type = "sqlite";
    public readonly schema: Record<string, unknown> = {
      collection_articles: articlesTable,
    };
    public db: unknown = {};
    public raw: SqlRawClient = {
      execute: async () => [],
      client: null,
    };

    private readonly _dialect: SqlDialect;
    private readonly _jsonMode: "sqlite" | "mariadb" | "pg";

    constructor(
      dialect: SqlDialect = SQLITE_DIALECT,
      jsonMode: "sqlite" | "mariadb" | "pg" = "sqlite",
    ) {
      super();
      this._dialect = dialect;
      this._jsonMode = jsonMode;
      this.type = dialect.id;
    }

    public override get sqlDialect(): SqlDialect {
      return this._dialect;
    }

    public override get jsonPatchMergeMode(): "operator" | "subset" {
      return this._jsonMode === "pg" ? "operator" : "subset";
    }

    public override quoteIdentifier(identifier: string): string {
      return this._dialect.quoteIdent(identifier);
    }

    public override jsonMergeWrapper(colSql: string): { prefix: string; suffix: string } {
      if (this._jsonMode === "mariadb") {
        return { prefix: `JSON_MERGE_PATCH(COALESCE(${colSql}, '{}'), `, suffix: ")" };
      }
      return { prefix: `json_patch(COALESCE(${colSql}, '{}'), `, suffix: ")" };
    }

    public override getTable(collection: string): unknown {
      if (collection === "articles") return articlesTable;
      if (collection === "legacy") return legacyIdTable;
      return null;
    }

    public getJsonField(field: string): SQL {
      return sql.raw(`json_extract(data, '$.${field}')`);
    }

    public createDynamicTableDefinition(): unknown {
      return articlesTable;
    }

    protected isMissingTableError(): boolean {
      return false;
    }

    public async connect(): Promise<DatabaseResult<void>> {
      return { success: true, data: undefined };
    }

    public async disconnect(): Promise<DatabaseResult<void>> {
      return { success: true, data: undefined };
    }

    public isConnected(): boolean {
      return true;
    }

    public async getVersion(): Promise<DatabaseResult<string>> {
      return { success: true, data: "probe" };
    }

    public async clearDatabase(): Promise<DatabaseResult<void>> {
      return { success: true, data: undefined };
    }

    public getCapabilities(): DatabaseCapabilities {
      return {
        supportsTransactions: true,
        supportsIndexing: true,
        supportsFullTextSearch: false,
        supportsAggregation: true,
        supportsPartitioning: false,
        supportsStreaming: true,
        maxBatchSize: 1000,
        maxQueryComplexity: 100,
      };
    }

    public async transaction<T>(
      fn: (transaction: DatabaseTransaction) => Promise<DatabaseResult<T>>,
    ): Promise<DatabaseResult<T>> {
      return fn({} as DatabaseTransaction);
    }

    // Expose protected lifted helpers for direct contract assertions
    public exposeRenderDrizzleSql(query: SQL) {
      return this.renderDrizzleSql(query);
    }

    public exposePrepareBulkUpdateBatch(
      table: unknown,
      updates: Array<{ id: DatabaseId; data: Partial<Record<string, unknown>> }>,
      now: Date,
      options: BaseQueryOptions = {},
    ) {
      return this.prepareBulkUpdateBatch(table, updates, now, options);
    }

    public exposeBuildBulkUpdateCaseChunk(
      table: unknown,
      safeTableName: string,
      idColName: string,
      setCols: readonly string[],
      chunk: readonly Record<string, unknown>[],
      chunkIds: readonly string[],
      tenantSql: string,
      tenantParams: readonly unknown[],
      bindValue?: (value: unknown) => unknown,
    ) {
      return this.buildBulkUpdateCaseChunk(
        table,
        safeTableName,
        idColName,
        setCols,
        chunk,
        chunkIds,
        tenantSql,
        tenantParams,
        bindValue,
      );
    }

    public exposeBuildListSortIndexSpec(
      tableName: string,
      plan: ListIndexRequest,
      opts?: { includeDirection?: boolean; safeName?: (name: string) => string },
    ) {
      return this.buildListSortIndexSpec(tableName, plan, opts);
    }

    public exposeResolveAndRegisterModelSchema(schemaData: SqlModelSchemaInput): string {
      return this.resolveAndRegisterModelSchema(schemaData);
    }

    public exposeExtractTransactionRawHandle<T>(
      options: BaseQueryOptions | undefined,
      key: "sql" | "conn",
    ): T | null {
      return this.extractTransactionRawHandle<T>(options, key);
    }

    public exposeResolveTableOrThrow(table: unknown) {
      return this.resolveTableOrThrow(table);
    }

    public exposeInvalidCollectionResult(collection: unknown) {
      return this.invalidCollectionResult(collection);
    }

    public exposeGetIdColumn(table: unknown): Column | undefined {
      return this.getIdColumn(table);
    }

    public exposeIsJsonColumn(col: Column | undefined): boolean {
      return this.isJsonColumn(col);
    }

    public exposeMarkIntentionalDisconnect(): void {
      this.markIntentionalDisconnect();
    }

    public exposeInitNetworkQueueGate(name: string, poolMax: number): void {
      this.initNetworkQueueGate(name, poolMax);
    }

    public getQueueGate() {
      return this.queueGate;
    }

    public getMaterializedMap(key: string) {
      return this.materializedColumns.get(key);
    }
  }

  const originalLazySortEnv = process.env.SVELTY_LAZY_SORT_INDEXES;
  const originalQueueGateEnv = process.env.DATABASE_QUEUE_GATE;

  afterEach(() => {
    if (originalLazySortEnv === undefined) {
      delete process.env.SVELTY_LAZY_SORT_INDEXES;
    } else {
      process.env.SVELTY_LAZY_SORT_INDEXES = originalLazySortEnv;
    }
    if (originalQueueGateEnv === undefined) {
      delete process.env.DATABASE_QUEUE_GATE;
    } else {
      process.env.DATABASE_QUEUE_GATE = originalQueueGateEnv;
    }
  });

  describe("SqlAdapterCore shared pure helpers", () => {
    it("exports shared identifier and column constants", () => {
      expect(SAFE_SQL_FIELD_RE.test("created_at_2")).toBe(true);
      expect(SAFE_SQL_FIELD_RE.test("1bad")).toBe(false);
      expect(SAFE_SQL_FIELD_RE.test("bad;drop")).toBe(false);
      expect(MAX_LAZY_INDEXES).toBe(64);
      expect(RESERVED_DYNAMIC_COLUMNS.has("_id")).toBe(true);
      expect(RESERVED_DYNAMIC_COLUMNS.has("data")).toBe(true);
      expect(RESERVED_DYNAMIC_COLUMNS_EXTENDED.has("slug")).toBe(true);
      expect(RESERVED_DYNAMIC_COLUMNS_EXTENDED.has("publishedAt")).toBe(true);
    });

    it("areSqlValuesEqual compares primitives, Dates, plain objects, arrays, and nulls", () => {
      expect(areSqlValuesEqual(1, 1)).toBe(true);
      expect(areSqlValuesEqual("a", "a")).toBe(true);
      expect(areSqlValuesEqual(null, null)).toBe(true);
      expect(areSqlValuesEqual(1, "1")).toBe(false);
      expect(areSqlValuesEqual(null, undefined)).toBe(false);

      const t = 1_780_000_000_000;
      expect(areSqlValuesEqual(new Date(t), new Date(t))).toBe(true);
      expect(areSqlValuesEqual(new Date(t), new Date(t + 1))).toBe(false);

      expect(areSqlValuesEqual({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] })).toBe(true);
      expect(areSqlValuesEqual({ a: 1 }, { a: 2 })).toBe(false);
      expect(areSqlValuesEqual({ a: 1 }, null)).toBe(false);
    });

    it("collectRowColumnUnion preserves insertion order, respects exclusions, and ignores prototype keys", () => {
      const proto = { inherited: true };
      const row1 = Object.assign(Object.create(proto) as Record<string, unknown>, {
        _id: "1",
        status: "published",
        views: 10,
      });
      const row2: Record<string, unknown> = {
        id: "2",
        views: 20,
        data: '{"a":1}',
      };
      expect(collectRowColumnUnion([row1, row2], new Set(["_id", "id"]))).toEqual([
        "status",
        "views",
        "data",
      ]);
      expect(collectRowColumnUnion([])).toEqual([]);
    });

    it("stripUndefinedEntries removes undefined while retaining falsy and null values", () => {
      expect(
        stripUndefinedEntries({
          a: 0,
          b: "",
          c: false,
          d: null,
          e: undefined,
          f: "ok",
        }),
      ).toEqual({
        a: 0,
        b: "",
        c: false,
        d: null,
        f: "ok",
      });
    });

    it("getSqlErrorMessage safely normalizes Error, object-with-message, and primitives", () => {
      expect(getSqlErrorMessage(new Error("boom"))).toBe("boom");
      expect(getSqlErrorMessage({ message: "driver timeout" })).toBe("driver timeout");
      expect(getSqlErrorMessage({ message: 42 })).toBe("[object Object]");
      expect(getSqlErrorMessage("plain failure")).toBe("plain failure");
      expect(getSqlErrorMessage(null)).toBe("null");
    });

    it("listIndexRequest & boundedSqlIndexName validate eligible orders and cap names at 63 chars", () => {
      expect(
        listIndexRequest(
          [
            { name: "views", direction: "desc" },
            { name: "_id", direction: "desc" },
          ],
          ["tenantId"],
        ),
      ).toEqual({ column: "views", direction: "desc", withTenant: true });

      // Stock or mismatched orders are ignored
      expect(
        listIndexRequest(
          [
            { name: "updatedAt", direction: "desc" },
            { name: "_id", direction: "desc" },
          ],
          [],
        ),
      ).toBeNull();
      expect(
        listIndexRequest(
          [
            { name: "views", direction: "asc" },
            { name: "_id", direction: "desc" },
          ],
          [],
        ),
      ).toBeNull();
      expect(
        listIndexRequest(
          [
            { name: "bad;col", direction: "asc" },
            { name: "_id", direction: "asc" },
          ],
          [],
        ),
      ).toBeNull();

      const shortName = "collection_articles_views_t_list_id";
      expect(boundedSqlIndexName(shortName)).toBe(shortName);

      const longName = `collection_${"very_long_collection_segment_".repeat(4)}views_t_list_id`;
      const bounded = boundedSqlIndexName(longName);
      expect(bounded.length).toBe(63);
      expect(boundedSqlIndexName(longName)).toBe(bounded);
    });
  });

  describe("SqlAdapterCore lifted protected helpers", () => {
    it("renderDrizzleSql respects SQLite, PostgreSQL, and MariaDB quoting and placeholders", () => {
      const query = sql`SELECT ${articlesTable._id} FROM ${articlesTable} WHERE ${articlesTable.status} = ${"published"} AND ${articlesTable.views} > ${5}`;

      const sqliteProbe = new ProbeSqlAdapter(SQLITE_DIALECT, "sqlite");
      const sqliteRendered = sqliteProbe.exposeRenderDrizzleSql(query);
      expect(sqliteRendered).not.toBeNull();
      expect(sqliteRendered?.sql).toContain('"collection_articles"');
      expect(sqliteRendered?.sql).toContain("= ? AND");
      expect(sqliteRendered?.params).toEqual(["published", 5]);

      const pgProbe = new ProbeSqlAdapter(POSTGRES_DIALECT, "pg");
      const pgRendered = pgProbe.exposeRenderDrizzleSql(query);
      expect(pgRendered).not.toBeNull();
      expect(pgRendered?.sql).toContain('"collection_articles"');
      expect(pgRendered?.sql).toContain("= $1 AND");
      expect(pgRendered?.sql).toContain("> $2");
      expect(pgRendered?.params).toEqual(["published", 5]);

      const mariaProbe = new ProbeSqlAdapter(MARIADB_DIALECT, "mariadb");
      const mariaRendered = mariaProbe.exposeRenderDrizzleSql(query);
      expect(mariaRendered).not.toBeNull();
      expect(mariaRendered?.sql).toContain("`collection_articles`");
      expect(mariaRendered?.sql).toContain("= ? AND");
      expect(mariaRendered?.params).toEqual(["published", 5]);

      // Non-renderable object returns null cleanly
      expect(sqliteProbe.exposeRenderDrizzleSql({} as unknown as SQL)).toBeNull();
    });

    it("prepareBulkUpdateBatch validates batch size, PK, JSON merge eligibility, and setCols", () => {
      const probe = new ProbeSqlAdapter(SQLITE_DIALECT, "sqlite");
      const now = new Date("2026-10-01T12:00:00.000Z");

      // < 2 rows declines batch fast path
      expect(
        probe.exposePrepareBulkUpdateBatch(
          articlesTable,
          [{ id: "a1" as DatabaseId, data: { status: "published" } }],
          now,
        ),
      ).toBeNull();

      // Table without _id or id declines cleanly
      expect(
        probe.exposePrepareBulkUpdateBatch(
          noPkTable,
          [
            { id: "a1" as DatabaseId, data: { message: "one" } },
            { id: "a2" as DatabaseId, data: { message: "two" } },
          ],
          now,
        ),
      ).toBeNull();

      // Nested object in partial JSON patch declines 1-statement merge on SQLite/MariaDB
      expect(
        probe.exposePrepareBulkUpdateBatch(
          articlesTable,
          [
            { id: "a1" as DatabaseId, data: { seo: { title: "nested" } } },
            { id: "a2" as DatabaseId, data: { title: "flat" } },
          ],
          now,
        ),
      ).toBeNull();

      // Valid heterogeneous batch strips PK and preserves setCols
      const batch = probe.exposePrepareBulkUpdateBatch(
        articlesTable,
        [
          { id: "a1" as DatabaseId, data: { status: "published", views: 10, title: "One" } },
          { id: "a2" as DatabaseId, data: { status: "published", views: 20 } },
        ],
        now,
      );
      expect(batch).not.toBeNull();
      expect(batch?.safeTableName).toBe("collection_articles");
      expect(batch?.idColName).toBe("_id");
      expect(batch?.setCols).not.toContain("_id");
      expect(batch?.setCols).not.toContain("id");
      expect(batch?.setCols).toEqual(
        expect.arrayContaining(["status", "views", "updatedAt", "data"]),
      );
    });

    it("buildBulkUpdateCaseChunk folds constant columns, emits CASE ladders for varying columns, and wraps JSON merges per dialect", () => {
      const sqliteProbe = new ProbeSqlAdapter(SQLITE_DIALECT, "sqlite");
      const now = new Date("2026-10-01T12:00:00.000Z");

      const batch = sqliteProbe.exposePrepareBulkUpdateBatch(
        articlesTable,
        [
          { id: "a1" as DatabaseId, data: { status: "published", views: 10, title: "One" } },
          { id: "a2" as DatabaseId, data: { status: "published", views: 20 } },
        ],
        now,
      );
      expect(batch).not.toBeNull();

      const chunk = sqliteProbe.exposeBuildBulkUpdateCaseChunk(
        articlesTable,
        batch!.safeTableName,
        batch!.idColName,
        batch!.setCols,
        batch!.prepared,
        ["a1", "a2"],
        ' AND "tenantId" = ?',
        ["t-1"],
        (v) => (v instanceof Date ? v.getTime() : v),
      );

      // Constant columns (`status` and `updatedAt`) compile to plain `= ?`, NOT a CASE ladder
      expect(chunk.sql).toContain('"status" = ?');
      expect(chunk.sql).toContain('"updatedAt" = ?');
      expect(chunk.sql).not.toContain('CASE "_id" WHEN ? THEN ? WHEN ? THEN ? ELSE "status"');

      // Varying column (`views`) compiles to CASE ladder
      expect(chunk.sql).toContain('CASE "_id" WHEN ? THEN ? WHEN ? THEN ? ELSE "views" END');

      // Partial JSON `data` patch wraps with SQLite json_patch
      expect(chunk.sql).toContain(
        'json_patch(COALESCE("data", \'{}\'), CASE "_id" WHEN ? THEN ? ELSE "data" END)',
      );

      // WHERE clause binds chunkIds followed by tenantParams
      expect(chunk.sql).toContain('WHERE "_id" IN (?, ?) AND "tenantId" = ?');
      expect(chunk.params.slice(-3)).toEqual(["a1", "a2", "t-1"]);
      // bindValue serialized Date to ms timestamp
      expect(chunk.params).toContain(now.getTime());

      // MariaDB dialect quotes with backticks and wraps JSON merge with JSON_MERGE_PATCH
      const mariaProbe = new ProbeSqlAdapter(MARIADB_DIALECT, "mariadb");
      const mariaBatch = mariaProbe.exposePrepareBulkUpdateBatch(
        articlesTable,
        [
          { id: "m1" as DatabaseId, data: { status: "draft", title: "Alpha" } },
          { id: "m2" as DatabaseId, data: { status: "draft", title: "Alpha" } },
        ],
        now,
      );
      expect(mariaBatch).not.toBeNull();
      const mariaChunk = mariaProbe.exposeBuildBulkUpdateCaseChunk(
        articlesTable,
        mariaBatch!.safeTableName,
        mariaBatch!.idColName,
        mariaBatch!.setCols,
        mariaBatch!.prepared,
        ["m1", "m2"],
        "",
        [],
      );
      expect(mariaChunk.sql).toContain("UPDATE `collection_articles` SET ");
      expect(mariaChunk.sql).toContain("`status` = ?");
      expect(mariaChunk.sql).toContain("`data` = JSON_MERGE_PATCH(COALESCE(`data`, '{}'), ?)");
      expect(mariaChunk.sql).toContain("WHERE `_id` IN (?, ?)");
    });

    it("buildListSortIndexSpec honors env kill-switch, safety regex, direction flag, tenant prefix, and dialect quoting", () => {
      const pgProbe = new ProbeSqlAdapter(POSTGRES_DIALECT, "pg");
      const mariaProbe = new ProbeSqlAdapter(MARIADB_DIALECT, "mariadb");

      const planWithTenant: ListIndexRequest = {
        column: "views",
        direction: "desc",
        withTenant: true,
      };
      const planGlobal: ListIndexRequest = { column: "views", direction: "asc", withTenant: false };

      expect(
        pgProbe.exposeBuildListSortIndexSpec("collection_articles", planWithTenant, {
          includeDirection: true,
        }),
      ).toEqual({
        safeTable: "collection_articles",
        safeCol: "views",
        indexName: "collection_articles_views_t_list_id",
        cols: '("tenantId", "views" DESC, "_id" DESC)',
      });

      expect(
        mariaProbe.exposeBuildListSortIndexSpec("collection_articles", planGlobal, {
          includeDirection: false,
        }),
      ).toEqual({
        safeTable: "collection_articles",
        safeCol: "views",
        indexName: "collection_articles_views_o_list_id",
        cols: "(`views`, `_id`)",
      });

      // Unsafe column returns null
      expect(
        pgProbe.exposeBuildListSortIndexSpec("collection_articles", {
          column: "views;DROP TABLE x",
          direction: "asc",
          withTenant: false,
        }),
      ).toBeNull();

      // Kill-switch returns null
      process.env.SVELTY_LAZY_SORT_INDEXES = "0";
      expect(
        pgProbe.exposeBuildListSortIndexSpec("collection_articles", planWithTenant),
      ).toBeNull();
    });

    it("resolveAndRegisterModelSchema validates identity, accepts numeric id, and registers materialized columns", () => {
      const probe = new ProbeSqlAdapter(SQLITE_DIALECT, "sqlite");

      expect(() => probe.exposeResolveAndRegisterModelSchema({})).toThrow(
        "Schema must have an _id or name",
      );

      const numericId = probe.exposeResolveAndRegisterModelSchema({
        id: 42,
        slug: "books",
        fields: [{ db_fieldName: "rating", type: "number", materialize: true }],
      });
      expect(numericId).toBe("42");
      expect(probe.getMaterializedMap("42")?.get("rating")).toBe("integer");
      expect(probe.getMaterializedMap("books")?.get("rating")).toBe("integer");
    });

    it("extractTransactionRawHandle prefers explicit handle, falls back to session.client, and returns null otherwise", () => {
      const probe = new ProbeSqlAdapter(POSTGRES_DIALECT, "pg");
      const explicitSql = { tag: "explicit-pg" };
      const sessionClient = { tag: "session-client" };

      expect(
        probe.exposeExtractTransactionRawHandle<{ tag: string }>(
          {
            transaction: {
              sql: explicitSql,
              db: { session: { client: sessionClient } },
            } as unknown as DatabaseTransaction,
          },
          "sql",
        ),
      ).toBe(explicitSql);

      expect(
        probe.exposeExtractTransactionRawHandle<{ tag: string }>(
          {
            transaction: {
              db: { session: { client: sessionClient } },
            } as unknown as DatabaseTransaction,
          },
          "conn",
        ),
      ).toBe(sessionClient);

      expect(probe.exposeExtractTransactionRawHandle(undefined, "sql")).toBeNull();
    });

    it("covers resolveTableOrThrow, invalidCollectionResult, getIdColumn, isJsonColumn, disconnect marker, and queue gate init", () => {
      const probe = new ProbeSqlAdapter(SQLITE_DIALECT, "sqlite");

      expect(probe.exposeResolveTableOrThrow("articles")).toBe(articlesTable);
      expect(probe.exposeResolveTableOrThrow(legacyIdTable)).toBe(legacyIdTable);
      expect(() => probe.exposeResolveTableOrThrow("nonexistent")).toThrow(
        "Table not found: nonexistent",
      );

      expect(probe.exposeInvalidCollectionResult(123)).toEqual({
        success: false,
        message: "Invalid collection: expected string, got number",
        error: {
          code: "INVALID_COLLECTION",
          message: "Collection name must be a string",
        },
      });

      expect(probe.exposeGetIdColumn(articlesTable)?.name).toBe("_id");
      expect(probe.exposeGetIdColumn(legacyIdTable)?.name).toBe("id");
      expect(probe.exposeGetIdColumn(noPkTable)).toBeUndefined();

      expect(probe.exposeIsJsonColumn(probe.getColumn(articlesTable, "data"))).toBe(true);
      expect(probe.exposeIsJsonColumn(probe.getColumn(articlesTable, "status"))).toBe(false);
      expect(probe.exposeIsJsonColumn(undefined)).toBe(false);

      probe.exposeMarkIntentionalDisconnect();
      expect(
        (probe as unknown as { __intentionalDisconnect__?: boolean }).__intentionalDisconnect__,
      ).toBe(true);

      process.env.DATABASE_QUEUE_GATE = "0";
      probe.exposeInitNetworkQueueGate("TestDisabled", 4);
      expect(probe.getQueueGate()).toBeUndefined();

      delete process.env.DATABASE_QUEUE_GATE;
      probe.exposeInitNetworkQueueGate("TestEnabled", 4);
      expect(probe.getQueueGate()).not.toBeNull();
    });
  });
});

describe("sql-adapter-helpers", () => {
  describe("quoteSqlIdentifier", () => {
    it("quotes with ANSI double quotes by default", () => {
      expect(quoteSqlIdentifier("data")).toBe('"data"');
    });

    it("quotes with MariaDB backticks", () => {
      expect(quoteSqlIdentifier("data", "`")).toBe("`data`");
    });

    it("doubles an embedded ANSI quote", () => {
      expect(quoteSqlIdentifier('a"b')).toBe('"a""b"');
    });

    it("doubles an embedded backtick", () => {
      expect(quoteSqlIdentifier("a`b", "`")).toBe("`a``b`");
    });

    it("quotes an empty identifier", () => {
      expect(quoteSqlIdentifier("")).toBe('""');
      expect(quoteSqlIdentifier("", "`")).toBe("``");
    });
  });

  describe("quoteSqlIdentifierList", () => {
    it("joins ANSI identifiers with a comma", () => {
      expect(quoteSqlIdentifierList(["a", "b", "c"])).toBe('"a", "b", "c"');
    });

    it("joins backtick identifiers with a comma", () => {
      expect(quoteSqlIdentifierList(["_id", "updatedAt"], "`")).toBe("`_id`, `updatedAt`");
    });

    it("returns an empty string for no identifiers", () => {
      expect(quoteSqlIdentifierList([])).toBe("");
    });
  });

  describe("json path builders", () => {
    it("splits a plain field into one segment", () => {
      expect(jsonPathSegments("title")).toEqual(["title"]);
    });

    it("splits a nested field", () => {
      expect(jsonPathSegments("meta.count")).toEqual(["meta", "count"]);
    });

    it("builds the MariaDB dot path for plain and nested fields", () => {
      expect(buildMariaDbJsonPath("title")).toBe("$.title");
      expect(buildMariaDbJsonPath("meta.count")).toBe("$.meta.count");
    });

    it("builds the PostgreSQL brace path only for nested fields", () => {
      expect(buildPostgresJsonPath("title")).toBeNull();
      expect(buildPostgresJsonPath("meta.count")).toBe("{meta,count}");
      expect(buildPostgresJsonPath("a.b.c")).toBe("{a,b,c}");
    });

    it("round-trips through the segment splitter", () => {
      const field = "meta.stats.views";
      expect(jsonPathSegments(field).join(".")).toBe(field);
      expect(buildMariaDbJsonPath(field)).toBe(`$.${field}`);
      expect(buildPostgresJsonPath(field)).toBe("{meta,stats,views}");
    });
  });

  describe("computeRowChunkSize", () => {
    it("divides the budget by parameters per row", () => {
      expect(computeRowChunkSize(10, 100)).toBe(10);
    });

    it("floors a partial row", () => {
      expect(computeRowChunkSize(7, 100)).toBe(14);
    });

    it("never returns zero when one row exceeds the budget", () => {
      expect(computeRowChunkSize(1000, 100)).toBe(1);
    });

    it("treats a non-positive parameters-per-row as one", () => {
      expect(computeRowChunkSize(0, 100)).toBe(100);
      expect(computeRowChunkSize(-5, 50)).toBe(50);
    });

    it("never returns zero for a non-positive budget", () => {
      expect(computeRowChunkSize(10, 0)).toBe(1);
    });

    it("truncates fractional inputs", () => {
      expect(computeRowChunkSize(3.9, 10)).toBe(3);
    });
  });

  describe("buildMultiRowValuesSql", () => {
    it("emits DEFAULT for values the binder declines", () => {
      const result = buildMultiRowValuesSql([{ a: 1 }, { a: 2, b: 3 }], {
        columns: ["a", "b"],
        defaultSql: "DEFAULT",
        bind: (value) => (value === undefined ? null : { placeholder: "?", param: value }),
      });

      expect(result.valuesSql).toBe("(?, DEFAULT), (?, ?)");
      expect(result.params).toEqual([1, 2, 3]);
    });

    it("numbers placeholders from the accumulated parameter count", () => {
      const result = buildMultiRowValuesSql([{ a: "x", b: "y" }], {
        columns: ["a", "b"],
        defaultSql: "default",
        bind: (value, _column, paramIndex) => ({
          placeholder: `$${paramIndex + 1}`,
          param: value,
        }),
      });

      expect(result.valuesSql).toBe("($1, $2)");
      expect(result.params).toEqual(["x", "y"]);
    });

    it("supports a per-column placeholder suffix", () => {
      const result = buildMultiRowValuesSql([{ data: { a: 1 }, title: "t" }], {
        columns: ["data", "title"],
        defaultSql: "default",
        bind: (value, column, paramIndex) => ({
          placeholder: column === "data" ? `$${paramIndex + 1}::jsonb` : `$${paramIndex + 1}`,
          param: value,
        }),
      });

      expect(result.valuesSql).toBe("($1::jsonb, $2)");
    });

    it("binds an explicit null (null is a value, not DEFAULT)", () => {
      const result = buildMultiRowValuesSql([{ a: null }], {
        columns: ["a"],
        defaultSql: "DEFAULT",
        bind: () => ({ placeholder: "?", param: null }),
      });

      expect(result.valuesSql).toBe("(?)");
      expect(result.params).toEqual([null]);
    });

    it("returns an empty body for no rows", () => {
      const result = buildMultiRowValuesSql([], {
        columns: ["a"],
        defaultSql: "DEFAULT",
        bind: () => ({ placeholder: "?", param: 1 }),
      });

      expect(result.valuesSql).toBe("");
      expect(result.params).toEqual([]);
    });
  });

  describe("buildDynamicColumnAdditions", () => {
    const reserved = new Set(["status", "tenantId"]);

    it("classifies integer, boolean, and fallback varchar columns", () => {
      const result = buildDynamicColumnAdditions(
        new Map([
          ["views", "integer"],
          ["featured", "boolean"],
          ["title", "string"],
        ]),
        reserved,
      );

      expect(result.columns).toEqual([
        { name: "views", kind: "integer" },
        { name: "featured", kind: "boolean" },
        { name: "title", kind: "varchar" },
      ]);
      expect(result.booleanColumns).toEqual(["featured"]);
    });

    it("skips reserved core columns", () => {
      const result = buildDynamicColumnAdditions(
        new Map([
          ["status", "string"],
          ["tenantId", "string"],
        ]),
        reserved,
      );

      expect(result.columns).toEqual([]);
      expect(result.booleanColumns).toEqual([]);
    });

    it("returns empty additions when there is no column map", () => {
      expect(buildDynamicColumnAdditions(undefined, reserved)).toEqual({
        columns: [],
        booleanColumns: [],
      });
    });
  });

  describe("buildJsonDataReadSql", () => {
    it("uses MariaDB backticks and the question-mark placeholder", () => {
      expect(
        buildJsonDataReadSql({
          tableName: "content_articles",
          idColumn: "_id",
          quote: "`",
          idPlaceholder: "?",
          tenantSql: " AND `tenantId` = ?",
        }),
      ).toBe("SELECT `data` FROM `content_articles` WHERE `_id` = ? AND `tenantId` = ? LIMIT 1");
    });

    it("uses PostgreSQL double quotes and numbered placeholders", () => {
      expect(
        buildJsonDataReadSql({
          tableName: "content_articles",
          idColumn: "_id",
          quote: '"',
          idPlaceholder: "$1",
          tenantSql: ' AND "tenantId" = $2',
        }),
      ).toBe('SELECT "data" FROM "content_articles" WHERE "_id" = $1 AND "tenantId" = $2 LIMIT 1');
    });

    it("omits the tenant predicate when the clause is empty", () => {
      expect(
        buildJsonDataReadSql({
          tableName: "content_articles",
          idColumn: "_id",
          quote: '"',
          idPlaceholder: "$1",
          tenantSql: "",
        }),
      ).toBe('SELECT "data" FROM "content_articles" WHERE "_id" = $1 LIMIT 1');
    });
  });
});
