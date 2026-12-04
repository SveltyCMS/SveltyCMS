/**
 * @file tests/unit/databases/sql-adapter-core-shared-helpers.test.ts
 * @description Unit tests for the shared pure utilities and lifted protected
 * `SqlAdapterCore` helpers shared across PostgreSQL, SQLite, and MariaDB adapters.
 *
 * ### Features:
 * - Pure helpers: `areSqlValuesEqual`, `collectRowColumnUnion`, `stripUndefinedEntries`,
 *   `getSqlErrorMessage`, `listIndexRequest`, `boundedSqlIndexName`
 * - Shared `SqlAdapterCore` helpers: `renderDrizzleSql`, `prepareBulkUpdateBatch`,
 *   `buildBulkUpdateCaseChunk`, `buildListSortIndexSpec`, `resolveAndRegisterModelSchema`,
 *   `extractTransactionRawHandle`, `resolveTableOrThrow`, `invalidCollectionResult`,
 *   `getIdColumn`, `isJsonColumn`, `markIntentionalDisconnect`, `initNetworkQueueGate`
 * - Multi-dialect quoting & placeholder parity (SQLite, PostgreSQL, MariaDB)
 */

import { afterEach, describe, expect, it } from "vitest";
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
    expect(pgProbe.exposeBuildListSortIndexSpec("collection_articles", planWithTenant)).toBeNull();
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
