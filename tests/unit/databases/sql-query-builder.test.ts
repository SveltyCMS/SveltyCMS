/**
 * @file tests/unit/databases/sql-query-builder.test.ts
 * @description Unit tests for SqlQueryBuilder compilation, operators, distinct queries,
 * read paths, cache invalidation, and SQLite-backed differential fuzzing.
 *
 * Features:
 * - Compiled SQL cache invalidation on schema changes
 * - Query compilation for projections, filters, sort, and keyset pagination
 * - Differential fuzzing against a real SQLite adapter
 * - distinct / operator / fallback-where semantics
 * - Read-path query building and result handling
 */

import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { sqliteTable, text, integer, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { sql, type SQL, asc, desc } from "drizzle-orm";
import {
  clearCompiledSqlCache,
  SqlQueryBuilder,
  SQLITE_DIALECT,
  MARIADB_DIALECT,
  POSTGRES_DIALECT,
  type SqlDialect,
  type SqlQueryBuilderCore,
  readCount,
} from "@src/databases/core/sql-query-builder";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import type {
  BaseEntity,
  DatabaseId,
  DatabaseResult,
  FindPageResult,
  QueryFilter,
} from "@src/databases/db-interface";
import { withSystemScope } from "@src/databases/system-tenant-scope";
import { AppError } from "@utils/error-handling";
import {
  mergeKeysetFilter,
  buildFindPageResult,
  decodePageCursor,
  resolvePageSort,
  withIdTiebreaker,
} from "@src/databases/core/page-utils";
import { registerTableSchema } from "@src/databases/core/relational-utils";

describe("sql-query-builder-cache-invalidation", () => {
  const PROBE = "cc_invalidation_probe";

  function makeProbe(withExtraColumn: boolean) {
    const columns: Record<string, ReturnType<typeof text>> = {
      _id: text("_id").primaryKey(),
      status: text("status"),
      tenantId: text("tenantId"),
    };
    if (withExtraColumn) columns.extraCol = text("extraCol");
    return sqliteTable(PROBE, columns);
  }

  function compiledCore(table: ReturnType<typeof makeProbe>) {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const core = {
      db: { select: vi.fn() },
      getTable: () => table,
      getJsonField: () => sql`data`,
      handleError: () => ({
        success: false as const,
        message: "err",
        error: { code: "TEST_ERR", message: "err" },
      }),
      notImplemented: () => ({
        success: false as const,
        message: "ni",
        error: { code: "TEST_NI", message: "ni" },
      }),
      registerReadSchema: vi.fn(),
      executeCompiled: async (sqlText: string, params: readonly unknown[]) => {
        calls.push({ sql: sqlText, params });
        return [];
      },
      noteListSort: vi.fn(),
    };
    return { core, calls };
  }

  describe("compiled SQL cache invalidation on DDL", () => {
    it("serves a stale SELECT * plan until clearCompiledSqlCache() is called", async () => {
      // First compile caches the 3-column shape for the probe table.
      const first = compiledCore(makeProbe(false));
      await new SqlQueryBuilder(first.core, PROBE, SQLITE_DIALECT).execute();
      expect(first.calls[0].sql).not.toContain("extraCol");

      // A rebuilt table def with the same name adds a column. The cache key is a
      // shape signature, so without clearing it still returns the stale 3-column SQL.
      const second = compiledCore(makeProbe(true));
      await new SqlQueryBuilder(second.core, PROBE, SQLITE_DIALECT).execute();
      expect(second.calls[0].sql).not.toContain("extraCol");

      // DDL invalidates the cache; the next compile sees the new physical column.
      clearCompiledSqlCache();
      const third = compiledCore(makeProbe(true));
      await new SqlQueryBuilder(third.core, PROBE, SQLITE_DIALECT).execute();
      expect(third.calls[0].sql).toContain("extraCol");
    });
  });
});

describe("sql-query-builder-compile", () => {
  // A fresh table per dialect — the builder memoizes compiled table metadata per
  // table object, so reusing one table across dialects would leak quoting.
  function makePosts() {
    return sqliteTable("posts", {
      _id: text("_id").primaryKey(),
      status: text("status"),
      value: integer("value"),
      tenantId: text("tenantId"),
      createdAt: text("createdAt"),
    });
  }

  const COLS = ["_id", "status", "value", "tenantId", "createdAt"];

  function compiledCore(table: ReturnType<typeof makePosts>, rows: unknown[] = []) {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const select = vi.fn();
    const core = {
      db: { select },
      getTable: () => table,
      getJsonField: () => sql`data`,
      handleError: () => ({
        success: false as const,
        message: "err",
        error: { code: "TEST_ERR", message: "err" },
      }),
      notImplemented: () => ({
        success: false as const,
        message: "ni",
        error: { code: "TEST_NI", message: "ni" },
      }),
      registerReadSchema: vi.fn(),
      executeCompiled: async (sqlText: string, params: readonly unknown[]) => {
        calls.push({ sql: sqlText, params });
        return rows;
      },
      noteListSort: vi.fn(),
    };
    return { core, calls, select };
  }

  function chainFrom(rows: unknown[]) {
    const chain: Record<string, unknown> = {};
    chain.$dynamic = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = () => chain;
    chain.offset = () => chain;
    // oxlint-disable-next-line unicorn/no-thenable
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  }

  describe("SqlQueryBuilder compiled physical-column shapes", () => {
    const dialects = [
      { name: "sqlite", dialect: SQLITE_DIALECT },
      { name: "postgresql", dialect: POSTGRES_DIALECT },
      { name: "mariadb", dialect: MARIADB_DIALECT },
    ] as const;

    for (const { name, dialect } of dialects) {
      const quote = dialect.quoteIdent;
      const bind = dialect.bindAt;
      const prefix = `SELECT ${COLS.map((c) => quote(c)).join(", ")}`;

      it(`compiles whereIn (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb.whereIn("status" as never, ["draft", "published"] as never).execute();
        if (!res.success) throw new Error("expected success");
        expect(select).not.toHaveBeenCalled();
        expect(calls).toHaveLength(1);
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE ${quote("status")} IN (${bind(0)}, ${bind(1)})`,
        );
        expect(calls[0].params).toEqual(["draft", "published"]);
      });

      it(`compiles whereNotIn (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb.whereNotIn("status" as never, ["archived"] as never).execute();
        if (!res.success) throw new Error("expected success");
        expect(select).not.toHaveBeenCalled();
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE ${quote("status")} NOT IN (${bind(0)})`,
        );
        expect(calls[0].params).toEqual(["archived"]);
      });

      it(`compiles whereBetween (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb.whereBetween("value" as never, 10 as never, 20 as never).execute();
        if (!res.success) throw new Error("expected success");
        expect(select).not.toHaveBeenCalled();
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE ${quote("value")} >= ${bind(0)} AND ${quote(
            "value",
          )} <= ${bind(1)}`,
        );
        expect(calls[0].params).toEqual([10, 20]);
      });

      it(`compiles orWhere of single-column eq alternatives (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb.orWhere([{ status: "draft" }, { status: "published" }]).execute();
        if (!res.success) throw new Error("expected success");
        expect(select).not.toHaveBeenCalled();
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE (${quote("status")} = ${bind(0)} OR ${quote(
            "status",
          )} = ${bind(1)})`,
        );
        expect(calls[0].params).toEqual(["draft", "published"]);
      });

      it(`compiles orWhere with an isnull alternative (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb.orWhere([{ status: null }, { status: "draft" }]).execute();
        if (!res.success) throw new Error("expected success");
        expect(select).not.toHaveBeenCalled();
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE (${quote("status")} IS NULL OR ${quote(
            "status",
          )} = ${bind(0)})`,
        );
        expect(calls[0].params).toEqual(["draft"]);
      });

      it(`preserves param order across mixed predicates (${name})`, async () => {
        const { core, calls } = compiledCore(makePosts());
        const qb = new SqlQueryBuilder(core, "posts", dialect);
        const res = await qb
          .where({ tenantId: "global" } as never)
          .whereIn("status" as never, ["draft", "published"] as never)
          .whereBetween("value" as never, 1 as never, 9 as never)
          .execute();
        if (!res.success) throw new Error("expected success");
        expect(calls[0].sql).toBe(
          `${prefix} FROM ${quote("posts")} WHERE ${quote("tenantId")} = ${bind(0)} AND ${quote(
            "status",
          )} IN (${bind(1)}, ${bind(2)}) AND ${quote("value")} >= ${bind(3)} AND ${quote(
            "value",
          )} <= ${bind(4)}`,
        );
        expect(calls[0].params).toEqual(["global", "draft", "published", 1, 9]);
      });

      it(`compiles whereIn count and reuses the SQL text when values change (${name})`, async () => {
        const { core, calls, select } = compiledCore(makePosts(), [{ count: 2 }]);
        const first = new SqlQueryBuilder(core, "posts", dialect);
        const res = await first.whereIn("status" as never, ["draft", "published"] as never).count();
        if (!res.success) throw new Error("expected success");
        expect(res.data).toBe(2);
        expect(select).not.toHaveBeenCalled();

        const second = new SqlQueryBuilder(core, "posts", dialect);
        await second.whereIn("status" as never, ["archived", "deleted"] as never).count();
        expect(calls).toHaveLength(2);
        // Same arity ⇒ same SQL text; only the bound values differ.
        expect(calls[0].sql).toBe(calls[1].sql);
        expect(calls[0].params).toEqual(["draft", "published"]);
        expect(calls[1].params).toEqual(["archived", "deleted"]);
      });
    }

    it("keeps JSON whereIn on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.whereIn("title" as never, ["Hello"] as never).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("keeps empty whereIn on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.whereIn("status" as never, [] as never).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("keeps non-bindable whereIn values on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.whereIn("status" as never, [{ nested: true }, {}] as never).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("keeps JSON whereBetween on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.whereBetween("title" as never, "a" as never, "b" as never).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("compiles a multi-field orWhere alternative as an AND-group inside the OR", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      const res = await qb
        .orWhere([{ status: "draft", value: 1 }, { status: "published" }])
        .execute();
      if (!res.success) throw new Error("expected success");
      expect(select).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain('WHERE (("status" = ? AND "value" = ?) OR "status" = ?)');
      expect(calls[0].params).toEqual(["draft", 1, "published"]);
    });

    it("keeps nested $or orWhere alternatives on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb
        .orWhere([{ $or: [{ status: "a" }, { status: "b" }] }, { status: "published" }])
        .execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("keeps JSON orWhere alternatives on Drizzle", async () => {
      const { core, calls, select } = compiledCore(makePosts());
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.orWhere([{ title: "Hello" }, { status: "draft" }]).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });
  });
});

describe("sql-query-builder-differential-fuzz", () => {
  interface FuzzArticle extends BaseEntity {
    title: string;
    status: string;
    views: number;
    tenantId?: DatabaseId | null;
  }

  interface SeedArticle {
    title: string;
    status: string;
    views: number;
    tenantId: DatabaseId | null;
  }

  type ArticleShape = Pick<FuzzArticle, "status" | "views">;

  const COLLECTION = "fuzz_articles";
  const TENANT_A = "tenant_alpha" as DatabaseId;
  const TENANT_B = "tenant_beta" as DatabaseId;
  const STATUSES = ["draft", "published", "archived"] as const;
  const VIEW_COUNTS = [5, 10, 25, 50, 75, 100, 250, 500] as const;
  const SEED_ROWS: SeedArticle[] = Array.from({ length: 40 }, (_, i) => {
    const status = STATUSES[i % STATUSES.length];
    const views = VIEW_COUNTS[i % VIEW_COUNTS.length];
    const tenantId = i % 4 === 0 ? null : i % 2 === 0 ? TENANT_A : TENANT_B;
    return { title: `Article ${i} - ${status}`, status, views, tenantId };
  });

  function assertSuccess<T>(
    res: DatabaseResult<T>,
  ): asserts res is { success: true; data: T; meta?: Record<string, unknown> } {
    expect(res.success).toBe(true);
    if (!res.success) throw new Error(res.message);
  }

  function expectSortedByViews(rows: ArticleShape[], direction: "asc" | "desc"): void {
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1].views;
      const curr = rows[i].views;
      if (direction === "asc") expect(curr).toBeGreaterThanOrEqual(prev);
      else expect(curr).toBeLessThanOrEqual(prev);
    }
  }

  function expectedTitles(predicate: (row: ArticleShape) => boolean): string[] {
    return SEED_ROWS.filter((row) => predicate(row))
      .map((row) => row.title)
      .sort();
  }

  describe("SqlQueryBuilder differential fuzz & semantic parity", () => {
    let adapter: SQLiteAdapter;

    async function findRows(
      filter: QueryFilter<FuzzArticle>,
      options?: Record<string, unknown>,
    ): Promise<FuzzArticle[]> {
      const res = await adapter.crud.findMany<FuzzArticle>(
        COLLECTION,
        filter,
        withSystemScope("testing", options),
      );
      assertSuccess(res);
      return res.data;
    }

    beforeAll(async () => {
      adapter = new SQLiteAdapter();
      const conn = await adapter.connect(":memory:");
      expect(conn.success).toBe(true);

      // Create table schema
      await adapter.createModel({
        _id: COLLECTION,
        name: COLLECTION,
        fields: [
          { db_fieldName: "title", widget: { Name: "Input" }, required: true },
          { db_fieldName: "status", widget: { Name: "Input" } },
          { db_fieldName: "views", widget: { Name: "Number" } },
          { db_fieldName: "tenantId", widget: { Name: "Input" } },
        ],
      });

      // Seed 40 deterministic articles
      for (const row of SEED_ROWS) {
        const res = await adapter.crud.insert<FuzzArticle>(
          COLLECTION,
          row,
          withSystemScope("testing"),
        );
        assertSuccess(res);
      }
    });

    afterAll(async () => {
      await adapter.disconnect();
    });

    describe("Differential operator parity", () => {
      it("matches in-memory expected results for range, list, and nested $and filters", async () => {
        const cases: Array<{
          name: string;
          filter: QueryFilter<FuzzArticle>;
          predicate: (row: ArticleShape) => boolean;
          sort?: "asc" | "desc";
        }> = [
          {
            name: "$gte/$lt range",
            filter: { views: { $gte: 25, $lt: 100 } },
            predicate: (row) => row.views >= 25 && row.views < 100,
            sort: "asc",
          },
          {
            name: "$in list",
            filter: { status: { $in: ["draft", "published"] } },
            predicate: (row) => row.status === "draft" || row.status === "published",
          },
          {
            name: "$nin list",
            filter: { status: { $nin: ["archived"] } },
            predicate: (row) => row.status !== "archived",
          },
          {
            name: "nested $and",
            filter: { $and: [{ status: "published" }, { views: { $gte: 50 } }] },
            predicate: (row) => row.status === "published" && row.views >= 50,
          },
        ];

        for (const testCase of cases) {
          const options = testCase.sort ? { sort: { views: testCase.sort } } : undefined;
          const rows = await findRows(testCase.filter, options);

          expect(rows.length, testCase.name).toBeGreaterThan(0);
          for (const row of rows) {
            expect(testCase.predicate(row), testCase.name).toBe(true);
          }
          expect(rows.map((row) => row.title).sort(), testCase.name).toEqual(
            expectedTitles(testCase.predicate),
          );
          if (testCase.sort) expectSortedByViews(rows, testCase.sort);
        }
      });

      it("matches exact results for findOne on non-ID physical fields", async () => {
        const firstRowRes = await adapter.crud.findMany<FuzzArticle>(
          COLLECTION,
          {},
          withSystemScope("testing", { limit: 1 }),
        );
        assertSuccess(firstRowRes);
        const target = firstRowRes.data[0];
        expect(target).toBeDefined();
        if (!target) throw new Error("expected at least one seeded article");

        const foundOne = await adapter.crud.findOne<FuzzArticle>(
          COLLECTION,
          { title: target.title },
          withSystemScope("testing"),
        );
        assertSuccess(foundOne);
        expect(foundOne.data?._id).toBe(target._id);
        expect(foundOne.data?.title).toBe(target.title);
      });

      it("returns null on findOne when no record matches", async () => {
        const foundOne = await adapter.crud.findOne<FuzzArticle>(
          COLLECTION,
          { title: "Non-existent title 999999" },
          withSystemScope("testing"),
        );
        assertSuccess(foundOne);
        expect(foundOne.data).toBeNull();
      });

      it("preserves _id and projects only requested columns", async () => {
        const res = await adapter.crud.findMany<FuzzArticle>(
          COLLECTION,
          { status: "published" },
          withSystemScope("testing", {
            fields: ["title", "views"] as never,
            limit: 5,
          }),
        );
        assertSuccess(res);
        expect(res.data.length).toBeGreaterThan(0);
        for (const row of res.data) {
          expect(row._id).toBeDefined();
          expect(row.title).toBeDefined();
          expect(row.views).toBeDefined();
        }
      });
    });

    describe("Keyset pagination stability", () => {
      it("iterates all records seamlessly without duplicates or omissions", async () => {
        const pageSize = 8;
        const seenIds = new Set<string>();
        let cursor: string | undefined = undefined;
        let hasMore = true;
        let iterations = 0;

        while (hasMore && iterations < 10) {
          iterations++;
          const pageRes: DatabaseResult<FindPageResult<FuzzArticle>> =
            await adapter.crud.findPage<FuzzArticle>(
              COLLECTION,
              {},
              withSystemScope("testing", {
                limit: pageSize,
                cursor,
                sort: { views: "desc" },
              }),
            );
          assertSuccess(pageRes);
          const pageData: FindPageResult<FuzzArticle> = pageRes.data;

          for (const item of pageData.items) {
            expect(seenIds.has(String(item._id))).toBe(false);
            seenIds.add(String(item._id));
          }

          hasMore = Boolean(pageData.hasMore && pageData.nextCursor);
          cursor = pageData.nextCursor;
        }

        // We seeded 40 items; all 40 should be traversed with zero duplication
        expect(seenIds.size).toBe(40);
      });
    });

    describe("Deterministic filter/sort sweep", () => {
      it("satisfies filter, limit, and ordering invariants for every deterministic round", async () => {
        const rounds: Array<{
          status: string;
          minViews: number;
          sortDir: "asc" | "desc";
          limit: number;
        }> = [
          { status: "draft", minViews: 0, sortDir: "asc", limit: 7 },
          { status: "published", minViews: 10, sortDir: "desc", limit: 9 },
          { status: "archived", minViews: 25, sortDir: "asc", limit: 5 },
          { status: "published", minViews: 50, sortDir: "desc", limit: 12 },
          { status: "draft", minViews: 5, sortDir: "desc", limit: 6 },
          { status: "archived", minViews: 0, sortDir: "asc", limit: 11 },
        ];

        for (const round of rounds) {
          const filter: QueryFilter<FuzzArticle> = {
            $and: [{ status: round.status }, { views: { $gte: round.minViews } }],
          };
          const rows = await findRows(filter, {
            limit: round.limit,
            sort: { views: round.sortDir },
          });

          expect(rows.length, JSON.stringify(round)).toBeLessThanOrEqual(round.limit);
          for (const row of rows) {
            expect(row.status, JSON.stringify(round)).toBe(round.status);
            expect(row.views, JSON.stringify(round)).toBeGreaterThanOrEqual(round.minViews);
          }
          expectSortedByViews(rows, round.sortDir);
        }
      });
    });
  });
});

describe("sql-query-builder-distinct", () => {
  interface Article extends BaseEntity {
    status: string;
  }

  const core: SqlQueryBuilderCore = { db: {} } as SqlQueryBuilderCore;

  function catchError(fn: () => unknown): unknown {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return null;
  }

  describe("SqlQueryBuilder.distinct", () => {
    const dialects: SqlDialect[] = [SQLITE_DIALECT, MARIADB_DIALECT, POSTGRES_DIALECT];

    it("throws UNSUPPORTED_OPERATION naming each adapter for a fielded distinct()", () => {
      for (const dialect of dialects) {
        const builder = new SqlQueryBuilder<Article>(core, "articles", dialect);

        const error = catchError(() => builder.distinct("status"));

        expect(error, dialect.id).toBeInstanceOf(AppError);
        const appError = error as AppError;
        expect(appError.code, dialect.id).toBe("UNSUPPORTED_OPERATION");
        expect(appError.status, dialect.id).toBe(501);
        expect(appError.message, dialect.id).toContain(dialect.id);
        expect(appError.message, dialect.id).toContain("distinct");
      }
    });

    it("rejects a field-less distinct() on every adapter too", () => {
      for (const dialect of dialects) {
        const builder = new SqlQueryBuilder<Article>(core, "articles", dialect);

        const error = catchError(() => builder.distinct());

        expect(error, dialect.id).toBeInstanceOf(AppError);
        const appError = error as AppError;
        expect(appError.code, dialect.id).toBe("UNSUPPORTED_OPERATION");
        expect(appError.status, dialect.id).toBe(501);
        expect(appError.message, dialect.id).toContain(dialect.id);
      }
    });
  });
});

describe("sql-query-builder-operators", () => {
  interface TestArticle extends BaseEntity {
    title: string;
    status: string;
    views: number;
    tags?: string[];
  }

  function makeArticlesTable() {
    return sqliteTable("articles", {
      _id: text("_id").primaryKey(),
      title: text("title").notNull(),
      status: text("status").notNull(),
      views: integer("views").notNull(),
      tenantId: text("tenantId"),
    });
  }

  const articlesTable = makeArticlesTable();

  function createCompilableCore(table: unknown = articlesTable) {
    const select = vi.fn();
    return {
      db: { select },
      getTable: vi.fn().mockReturnValue(table),
      getJsonField: vi.fn().mockImplementation((f: string) => sql`json_extract(data, ${`$.${f}`})`),
      handleError: vi.fn(),
      notImplemented: vi.fn(),
      registerReadSchema: vi.fn(),
      executeCompiled: vi.fn().mockResolvedValue([]),
    };
  }

  function chainFrom(rows: unknown[]) {
    const chain: Record<string, unknown> = {};
    chain.$dynamic = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = () => chain;
    chain.offset = () => chain;
    // oxlint-disable-next-line unicorn/no-thenable
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  }

  async function fallbackWhereSql(build: (qb: SqlQueryBuilder<TestArticle>) => void) {
    const core = createCompilableCore();
    let condition: SQL | undefined;
    const chain = chainFrom([]);
    chain.where = (next: SQL) => {
      condition = next;
      return chain;
    };
    core.db.select.mockReturnValue({ from: () => chain });

    const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);
    build(qb);
    expect(qb.compile("list")).toBeNull();
    const res = await qb.execute();
    expect(res.success).toBe(true);
    return {
      core,
      sqlText: condition ? new SQLiteSyncDialect().sqlToQuery(condition).sql : undefined,
    };
  }

  describe("SqlQueryBuilder operators & guards", () => {
    describe("guard assertions", () => {
      it("refuses function-based where conditions with clear error message", () => {
        const qb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );

        expect(() => {
          qb.where((() => true) as unknown as Partial<TestArticle>);
        }).toThrowError(/Function-based where conditions are not supported/);
      });

      it("refuses MongoDB-style operator objects in where()", () => {
        const qb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );

        expect(() => {
          qb.where({ status: { $in: ["draft", "published"] } } as unknown as Partial<TestArticle>);
        }).toThrowError(/Operator\/array values in where\(\) are not supported/);
      });

      it("treats prototype keys (`constructor`/`__proto__`) as JSON fields, never columns", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // A `constructor` key is an own property of the filter but not of the table.
        // It must not resolve to Object.prototype.constructor and be treated as a
        // physical column.
        qb.where({ constructor: "x" } as unknown as Partial<TestArticle>);
        expect(core.getJsonField).toHaveBeenCalledWith("constructor");
      });
    });

    describe("whereIn and whereNotIn edge cases", () => {
      it("compiles non-empty whereIn and whereNotIn on physical columns", () => {
        const inQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        inQb.whereIn("status", ["published", "archived"]);
        const inCompiled = inQb.compile("list");
        expect(inCompiled).not.toBeNull();
        expect(inCompiled?.sql).toContain('"status" IN (?, ?)');
        expect(inCompiled?.params).toEqual(["published", "archived"]);

        const notInQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        notInQb.whereNotIn("status", ["draft"]);
        const notInCompiled = notInQb.compile("list");
        expect(notInCompiled).not.toBeNull();
        expect(notInCompiled?.sql).toContain('"status" NOT IN (?)');
        expect(notInCompiled?.params).toEqual(["draft"]);
      });

      it("keeps empty whereIn/whereNotIn safe on the Drizzle fallback", async () => {
        const emptyIn = await fallbackWhereSql((qb) => qb.whereIn("status", []));
        expect(emptyIn.sqlText).toBe("false");

        const emptyNotIn = await fallbackWhereSql((qb) => qb.whereNotIn("status", []));
        expect(emptyNotIn.sqlText).toBe("true");

        const dynamicEmptyIn = await fallbackWhereSql((qb) =>
          qb.whereIn("category" as unknown as keyof TestArticle, [] as never),
        );
        expect(dynamicEmptyIn.sqlText).toBe("1=0");
        expect(dynamicEmptyIn.core.getJsonField).not.toHaveBeenCalled();

        const dynamicEmptyNotIn = await fallbackWhereSql((qb) =>
          qb.whereNotIn("category" as unknown as keyof TestArticle, [] as never),
        );
        expect(dynamicEmptyNotIn.sqlText).toBeUndefined();
      });

      it("handles dynamic JSON fields in whereIn when column is not physical", async () => {
        const core = createCompilableCore();
        const chain = chainFrom([]);
        core.db.select.mockReturnValue({ from: () => chain });
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // 'category' is not in tableColumns, should route to getJsonField
        qb.whereIn(
          "category" as unknown as keyof TestArticle,
          ["tech", "news"] as unknown as never,
        );
        expect(core.getJsonField).toHaveBeenCalledWith("category");
        expect(qb.compile("list")).toBeNull();
        const res = await qb.execute();
        expect(res.success).toBe(true);
      });
    });

    describe("whereNull, whereNotNull, whereBetween, and search", () => {
      it("compiles null checks, range checks, and escaped LIKE search with bound parameters", () => {
        const nullQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        nullQb.whereNull("status");
        const nullCompiled = nullQb.compile("list");
        expect(nullCompiled).not.toBeNull();
        expect(nullCompiled?.sql).toContain('WHERE "status" IS NULL');
        expect(nullCompiled?.params).toEqual([]);

        const notNullQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        notNullQb.whereNotNull("title");
        const notNullCompiled = notNullQb.compile("list");
        expect(notNullCompiled).not.toBeNull();
        expect(notNullCompiled?.sql).toContain('WHERE "title" IS NOT NULL');

        const betweenQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        betweenQb.whereBetween("views", 10, 100);
        const betweenCompiled = betweenQb.compile("list");
        expect(betweenCompiled).not.toBeNull();
        expect(betweenCompiled?.sql).toContain('"views" >= ? AND "views" <= ?');
        expect(betweenCompiled?.params).toEqual([10, 100]);

        const searchQb = new SqlQueryBuilder<TestArticle>(
          createCompilableCore(),
          "articles",
          SQLITE_DIALECT,
        );
        searchQb.search("100%_bonus\\test", ["title"]);
        const searchCompiled = searchQb.compile("list");
        expect(searchCompiled).not.toBeNull();
        expect(searchCompiled?.sql).toContain('"title" LIKE ? ESCAPE ?');
        expect(searchCompiled?.params).toEqual(["%100\\%\\_bonus\\\\test%", "\\"]);
      });
    });

    describe("dialect contracts", () => {
      it("pins quoting, placeholders, LIKE/ILIKE, capabilities, and compiled predicates per dialect", () => {
        const dialectCases = [
          {
            dialect: SQLITE_DIALECT,
            id: "sqlite",
            bindAt0: "?",
            bindAt9: "?",
            like: "LIKE",
            quoteInput: "title",
            quoted: '"title"',
            returning: false,
            mariaDoubleParseJson: false,
          },
          {
            dialect: POSTGRES_DIALECT,
            id: "postgresql",
            bindAt0: "$1",
            bindAt9: "$10",
            like: "ILIKE",
            quoteInput: "my_col",
            quoted: '"my_col"',
            returning: true,
            mariaDoubleParseJson: false,
          },
          {
            dialect: MARIADB_DIALECT,
            id: "mariadb",
            bindAt0: "?",
            bindAt9: "?",
            like: "LIKE",
            quoteInput: "created_at",
            quoted: "`created_at`",
            returning: false,
            mariaDoubleParseJson: true,
          },
        ] as const;

        for (const testCase of dialectCases) {
          const { dialect, id } = testCase;
          expect(dialect.id, id).toBe(testCase.id);
          expect(dialect.bindAt(0), id).toBe(testCase.bindAt0);
          expect(dialect.bindAt(9), id).toBe(testCase.bindAt9);
          expect(dialect.likeOperator, id).toBe(testCase.like);
          expect(dialect.quoteIdent(testCase.quoteInput), id).toBe(testCase.quoted);
          expect(dialect.supportsReturning, id).toBe(testCase.returning);
          expect(dialect.mariaDoubleParseJson, id).toBe(testCase.mariaDoubleParseJson);

          const compiled = new SqlQueryBuilder<TestArticle>(
            createCompilableCore(makeArticlesTable()),
            "articles",
            dialect,
          )
            .where({ status: "published" })
            .whereNull("title")
            .compile("list");
          expect(compiled, id).not.toBeNull();
          expect(compiled?.sql, id).toContain(
            `WHERE ${dialect.quoteIdent("status")} = ${dialect.bindAt(0)} AND ${dialect.quoteIdent("title")} IS NULL`,
          );
          expect(compiled?.params, id).toEqual(["published"]);

          const searchCompiled = new SqlQueryBuilder<TestArticle>(
            createCompilableCore(makeArticlesTable()),
            "articles",
            dialect,
          )
            .search("hello", ["title"])
            .compile("list");
          expect(searchCompiled, id).not.toBeNull();
          expect(searchCompiled?.sql, id).toContain(
            `${dialect.quoteIdent("title")} ${dialect.likeOperator} ${dialect.bindAt(0)} ESCAPE ${dialect.bindAt(1)}`,
          );
        }
      });
    });

    describe("readCount helper", () => {
      it("extracts count from standard object with number or bigint", () => {
        expect(readCount({ count: 42 })).toBe(42);
        expect(readCount({ count: 99n })).toBe(99);
        expect(readCount({ COUNT: 15 })).toBe(15);
        expect(readCount({ count: "123" })).toBe(123);
      });

      it("returns 0 for null, undefined, or empty rows", () => {
        expect(readCount(null)).toBe(0);
        expect(readCount(undefined)).toBe(0);
        expect(readCount({})).toBe(0);
        expect(readCount({ count: Number.NaN })).toBe(0);
      });
    });

    describe("applyFilterAndOptions and compilation", () => {
      it("compiles equality filter and pagination options to SQL with bound parameters", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.applyFilterAndOptions(
          { status: "published" },
          { limit: 25, offset: 50, sort: { views: "desc" } },
        );

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain('WHERE "status" = ?');
        expect(compiled?.sql).toContain('ORDER BY "views" DESC');
        expect(compiled?.sql).toContain("LIMIT ? OFFSET ?");
        expect(compiled?.params).toEqual(["published", 25, 50]);
      });

      it("compiles count queries for physical column filters", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", POSTGRES_DIALECT);

        qb.applyFilterAndOptions({ status: "active" });

        const compiled = qb.compile("count");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toBe('SELECT count(*) AS count FROM "articles" WHERE "status" = $1');
        expect(compiled?.params).toEqual(["active"]);
      });

      it("compiles search on physical columns with LIKE / ESCAPE", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.search("hello", ["title"]);
        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain('"title" LIKE ? ESCAPE ?');
        expect(compiled?.params).toContain("%hello%");
        expect(compiled?.params).toContain("\\");
      });

      it("compiles complex operators ($in, $gte, $lte) through applyFilterAndOptions", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.applyFilterAndOptions({
          status: { $in: ["draft", "review"] } as never,
          views: { $gte: 10, $lte: 100 } as never,
        });

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain('"status" IN (?, ?)');
        expect(compiled?.sql).toContain('"views" >= ? AND "views" <= ?');
        expect(compiled?.params).toEqual(["draft", "review", 10, 100]);
      });

      it("flattens a $and (keyset base + _id cursor) onto the compiled plan", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // Exactly the shape mergeKeysetFilter emits for a pure _id cursor over a
        // non-empty base query.
        qb.applyFilterAndOptions(
          { $and: [{ status: "published" }, { _id: { $lt: "cursor-id" } }] } as never,
          { limit: 10 },
        );

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain('WHERE "status" = ? AND "_id" < ?');
        expect(compiled?.params).toEqual(["published", "cursor-id", 10]);
      });

      it("compiles the compound keyset $or (leaf + $and tie group)", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // The compound cursor shape page-utils emits when sorting by a non-unique
        // field: one single-field comparator, one (field, _id) conjunction.
        qb.applyFilterAndOptions(
          {
            status: "published",
            $or: [{ views: { $lt: 50 } }, { $and: [{ views: 50 }, { _id: { $lt: "cursor-id" } }] }],
          } as never,
          { limit: 10, sort: { views: "desc" } },
        );

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain(
          '"status" = ? AND ("views" < ? OR ("views" = ? AND "_id" < ?))',
        );
        expect(compiled?.params).toEqual(["published", 50, 50, "cursor-id", 10]);
      });

      it("keeps an OR with a nested $or on the Drizzle path (never partially compiles)", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.applyFilterAndOptions(
          { $or: [{ $or: [{ status: "a" }, { status: "b" }] }, { views: 1 }] } as never,
          {},
        );

        expect(qb.compile("list")).toBeNull();
      });

      it("does not compile a $and that reaches a dynamic JSON field", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.applyFilterAndOptions(
          { $and: [{ status: "published" }, { category: "news" }] } as never,
          {
            limit: 10,
          },
        );

        expect(qb.compile("list")).toBeNull();
      });

      it("compiles the exact keyset filter mergeKeysetFilter emits for a compound sort", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // The register findPage takes: a base tenant filter plus an opaque
        // (views, _id) compound cursor.
        const filter = mergeKeysetFilter(
          { tenantId: "acme" },
          {
            id: "id-42",
            f: "views",
            v: 50,
            d: "desc",
          },
        );
        qb.applyFilterAndOptions(filter as never, { limit: 20, sort: { views: "desc" } });

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain(
          'WHERE "tenantId" = ? AND ("views" < ? OR ("views" = ? AND "_id" < ?))',
        );
        expect(compiled?.params).toEqual(["acme", 50, 50, "id-42", 20]);
      });

      it("preserves _id and selects only requested physical columns when options.fields is specified", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        qb.applyFilterAndOptions({ status: "published" } as never, {
          fields: ["title", "views"] as never,
          limit: 10,
        });

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain(
          'SELECT "_id", "title", "views" FROM "articles" WHERE "status" = ?',
        );
        expect(compiled?.params).toEqual(["published", 10]);
      });

      it("enforces tenant isolation and prevents tenant bypass via nested $and", () => {
        const core = createCompilableCore();
        const qb = new SqlQueryBuilder<TestArticle>(core, "articles", SQLITE_DIALECT);

        // An attacker attempts to inject a conflicting tenantId inside a nested $and
        qb.applyFilterAndOptions(
          { $and: [{ tenantId: "attacker-tenant" }, { status: "published" }] } as never,
          { tenantId: "victim-tenant" as never },
        );

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        // Must contain BOTH tenantId predicates, creating an impossible condition that returns 0 rows
        expect(compiled?.sql).toContain('"tenantId" = ?');
        expect(compiled?.params).toContain("victim-tenant");
        expect(compiled?.params).toContain("attacker-tenant");
      });
    });

    describe("compiled date-column coercion (keyset correctness)", () => {
      const datedTable = sqliteTable("dated_articles", {
        _id: text("_id").primaryKey(),
        status: text("status").notNull(),
        updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
      });

      it("binds Date (not the raw ISO string) for the keyset comparator and tie equality", () => {
        const core = createCompilableCore(datedTable);
        const qb = new SqlQueryBuilder<TestArticle>(core, "dated_articles", SQLITE_DIALECT);

        const iso = "2026-01-02T00:00:00.000Z";
        const filter = mergeKeysetFilter(
          { status: "published" },
          { id: "id-42", f: "updatedAt", v: iso, d: "desc" },
        );
        qb.applyFilterAndOptions(filter as never, { limit: 20, sort: { updatedAt: "desc" } });

        const compiled = qb.compile("list");
        expect(compiled).not.toBeNull();
        expect(compiled?.sql).toContain('"updatedAt" < ?');
        expect(compiled?.sql).toContain('"updatedAt" = ?');
        // A raw ISO string compares INTEGER < TEXT on SQLite (always true → page
        // overlap), so every date value must be a Date for the driver to map to
        // epoch millis via executePreparedStatement.
        const dateParams = (compiled?.params ?? []).filter((p) => p instanceof Date) as Date[];
        expect(dateParams).toHaveLength(2);
        expect(dateParams.every((d) => d.getTime() === Date.parse(iso))).toBe(true);
        expect(compiled?.params).not.toContain(iso);
        // Non-date columns still bind their raw values.
        expect(compiled?.params).toContain("published");
        expect(compiled?.params).toContain("id-42");
      });
    });
  });
});

describe("sql-query-builder-read", () => {
  function chainFrom(rows: unknown[]) {
    const chain: Record<string, unknown> = {};
    chain.$dynamic = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = (n: number) => {
      chain._limit = n;
      return chain;
    };
    chain.offset = () => chain;
    // Drizzle queries are thenable; the mock must be too so `await q` resolves.
    // oxlint-disable-next-line unicorn/no-thenable
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  }

  function createReadCore(overrides: Partial<SqlQueryBuilderCore> = {}): SqlQueryBuilderCore {
    return {
      db: {},
      getTable: () => ({}),
      getJsonField: () => sql`data`,
      handleError: () => ({
        success: false as const,
        message: "err",
        error: { code: "TEST_ERR", message: "err" },
      }),
      notImplemented: () => ({
        success: false as const,
        message: "ni",
        error: { code: "TEST_NI", message: "ni" },
      }),
      registerReadSchema: vi.fn(),
      ...overrides,
    };
  }

  describe("SqlQueryBuilder list/exists read path", () => {
    it("exists selects _id LIMIT 1 instead of COUNT(*)", async () => {
      const idCol = { name: "_id" };
      const table = { _id: idCol, status: { name: "status" } };
      const chain = chainFrom([{ id: "1" }]);
      const select = vi.fn((proj: unknown) => {
        expect(proj).toEqual({ id: idCol });
        return { from: () => chain };
      });
      const qb = new SqlQueryBuilder(
        createReadCore({
          db: { select },
          getTable: () => table,
        }),
        "posts",
        SQLITE_DIALECT,
      );

      const res = await qb.exists();
      if (!res.success) throw new Error("expected success");
      expect(res.success).toBe(true);
      expect(res.data).toBe(true);
      expect(chain._limit).toBe(1);
    });

    it("execute registers read schema before converting rows in place", async () => {
      registerTableSchema("posts", ["_id", "createdAt", "title"]);
      const createdAt = new Date("2026-01-01T00:00:00.000Z");
      const row = { _id: "1", createdAt, title: "Hello" };
      const chain = chainFrom([row]);
      const registerReadSchema = vi.fn();
      const qb = new SqlQueryBuilder(
        createReadCore({
          db: { select: () => ({ from: () => chain }) },
          getTable: () => ({ _id: {}, createdAt: {}, title: {} }),
          registerReadSchema,
        }),
        "posts",
        SQLITE_DIALECT,
      );

      const res = await qb.execute();
      if (!res.success) throw new Error("expected success");
      expect(registerReadSchema).toHaveBeenCalledWith("posts");
      expect(res.success).toBe(true);
      expect(res.data?.[0]).toBe(row);
      expect(row.createdAt).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  // ---------------------------------------------------------------------------
  // Paginated ORDER BY tie-breaker direction
  // ---------------------------------------------------------------------------

  describe("SqlQueryBuilder paginated ORDER BY tie-breaker", () => {
    const posts = sqliteTable("posts", {
      _id: text("_id").primaryKey(),
      status: text("status"),
      createdAt: text("createdAt"),
    });

    /** Builder whose select chain captures every orderBy(...) call against a real table. */
    function captureBuilder() {
      const captured: SQL[][] = [];
      const chain = chainFrom([]);
      chain.orderBy = (...clauses: SQL[]) => {
        captured.push(clauses);
        return chain;
      };

      const qb = new SqlQueryBuilder(
        createReadCore({
          db: { select: () => ({ from: () => chain }) },
          getTable: () => posts,
        }),
        "posts",
        SQLITE_DIALECT,
      );
      return { qb, captured };
    }

    /** Render the last captured ORDER BY to the exact SQL the dialect would emit. */
    function emittedOrderBy(captured: SQL[][]): string {
      const clauses = captured.at(-1) ?? [];
      return new SQLiteSyncDialect().sqlToQuery(sql.join(clauses, sql`, `)).sql;
    }

    /** Expected ORDER BY from explicit asc/desc() clauses (same dialect rendering). */
    function expectedOrderBy(clauses: SQL[]): string {
      return new SQLiteSyncDialect().sqlToQuery(sql.join(clauses, sql`, `)).sql;
    }

    /** Direction tokens per ORDER BY key, e.g. ["desc", "desc"]. */
    function directions(sqlText: string): string[] {
      return [...sqlText.matchAll(/\b(asc|desc)\b/gi)].map((m) => m[1].toLowerCase());
    }

    /** Order spec derived from captured clauses (field name + direction). */
    function orderSpec(clauses: SQL[]): Array<{ field: string; direction: "asc" | "desc" }> {
      return clauses.map((clause) => {
        const chunks = (clause as unknown as { queryChunks: unknown[] }).queryChunks;
        // Drizzle prefixes an empty StringChunk, then the column, then " asc"/" desc".
        const column = chunks.find((chunk) => (chunk as { name?: unknown }).name !== undefined) as {
          name: string;
        };
        const tail = chunks[chunks.length - 1] as { value?: string[] };
        const token = (tail?.value ?? []).join("").trim().toLowerCase();
        return { field: column.name, direction: token === "asc" ? "asc" : "desc" };
      });
    }

    it("follows a DESC primary sort (index-friendly composite, no mixed direction)", async () => {
      const { qb, captured } = captureBuilder();
      // The default collection-list sort (collection-service.ts) plus offset paginate.
      qb.sort("createdAt", "desc").paginate({ page: 1, pageSize: 10 });
      await qb.execute();

      const emitted = emittedOrderBy(captured);
      expect(emitted).toBe(expectedOrderBy([desc(posts.createdAt), desc(posts._id)]));
      expect(directions(emitted)).toEqual(["desc", "desc"]);
    });

    it("follows an ASC primary sort", async () => {
      const { qb, captured } = captureBuilder();
      qb.sort("createdAt", "asc").paginate({ page: 1, pageSize: 10 });
      await qb.execute();

      const emitted = emittedOrderBy(captured);
      expect(emitted).toBe(expectedOrderBy([asc(posts.createdAt), asc(posts._id)]));
      expect(directions(emitted)).toEqual(["asc", "asc"]);
    });

    it("matches the LAST clause of a multi-field sort", async () => {
      const { qb, captured } = captureBuilder();
      // `status` is a dynamic collection column — not part of the static BaseEntity shape.
      qb.sort("status" as unknown as keyof BaseEntity, "asc")
        .sort("createdAt", "desc")
        .paginate({ page: 1, pageSize: 10 });
      await qb.execute();

      const emitted = emittedOrderBy(captured);
      expect(emitted).toBe(
        expectedOrderBy([asc(posts.status), desc(posts.createdAt), desc(posts._id)]),
      );
      expect(directions(emitted)).toEqual(["asc", "desc", "desc"]);
    });

    it("keeps the historical ASC tie-breaker when no explicit sort is given", async () => {
      const { qb, captured } = captureBuilder();
      qb.paginate({ page: 2, pageSize: 10 });
      await qb.execute();

      expect(emittedOrderBy(captured)).toBe(expectedOrderBy([asc(posts._id)]));
    });

    it("does not duplicate an explicit _id sort key", async () => {
      const { qb, captured } = captureBuilder();
      qb.sort("_id", "desc").paginate({ page: 1, pageSize: 10 });
      await qb.execute();

      const emitted = emittedOrderBy(captured);
      expect(emitted).toBe(expectedOrderBy([desc(posts._id)]));
      expect(directions(emitted)).toEqual(["desc"]);
    });

    it("keyset cursor seek keeps comparison and _id sort in lockstep (before → desc)", async () => {
      const { qb, captured } = captureBuilder();
      qb.paginate({ pageSize: 10, cursor: "id-5", cursorDirection: "before" });
      await qb.execute();

      // `_id < cursor` must pair with `_id desc` — an `_id asc` clause here would
      // make page N+1 repeat page N.
      expect(directions(emittedOrderBy(captured))).toEqual(["desc"]);

      const { qb: afterQb, captured: afterCaptured } = captureBuilder();
      afterQb.paginate({ pageSize: 10, cursor: "id-5", cursorDirection: "after" });
      await afterQb.execute();
      expect(directions(emittedOrderBy(afterCaptured))).toEqual(["asc"]);
    });

    // -------------------------------------------------------------------------
    // Keyset round-trip: the test that catches a tie-breaker direction mismatch.
    // Cursor semantics come from the shared page-utils contract (mergeKeysetFilter
    // — used by both the SQL and Mongo findPage adapters); the ORDER BY is the one
    // emitted by this builder. A DESC primary sort paired with an `_id ASC`
    // tie-break makes page 2 re-emit page 1's rows on sort-value ties.
    // -------------------------------------------------------------------------
    type Row = { _id: string; createdAt: string };

    /** Minimal evaluator for the $and/$or/$lt/$gt keyset filters page-utils emits. */
    function matchesFilter(row: Row, filter: Record<string, unknown>): boolean {
      return Object.entries(filter).every(([key, value]) => {
        if (key === "$and") {
          return (value as Record<string, unknown>[]).every((f) => matchesFilter(row, f));
        }
        if (key === "$or") {
          return (value as Record<string, unknown>[]).some((f) => matchesFilter(row, f));
        }
        const actual = String(row[key as keyof Row]);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          const ops = value as Record<string, unknown>;
          if ("$lt" in ops) return actual < String(ops.$lt);
          if ("$gt" in ops) return actual > String(ops.$gt);
        }
        return actual === String(value);
      });
    }

    function bySpec(spec: Array<{ field: string; direction: "asc" | "desc" }>) {
      return (a: Row, b: Row) => {
        for (const { field, direction } of spec) {
          const av = String(a[field as keyof Row]);
          const bv = String(b[field as keyof Row]);
          if (av === bv) continue;
          const cmp = av < bv ? -1 : 1;
          return direction === "asc" ? cmp : -cmp;
        }
        return 0;
      };
    }

    /**
     * Walk every page exactly like findPage does (limit+1 → buildFindPageResult →
     * mergeKeysetFilter) but order rows with the clause spec emitted above.
     */
    async function walkKeyset(
      rows: Row[],
      pageSize: number,
      primary: { createdAt: -1 | 1 },
    ): Promise<string[]> {
      const { qb, captured } = captureBuilder();
      qb.sort("createdAt", primary.createdAt === 1 ? "asc" : "desc").paginate({
        page: 1,
        pageSize, // triggers the paginated tie-breaker path
      });
      await qb.execute();
      const spec = orderSpec(captured.at(-1) ?? []);

      const cursorSort = resolvePageSort(withIdTiebreaker(primary));
      const visited: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 50; guard++) {
        const decoded = decodePageCursor(cursor);
        const filter = decoded ? mergeKeysetFilter({}, decoded) : {};
        const matched = rows.filter((row) => matchesFilter(row, filter)).sort(bySpec(spec));
        const page = buildFindPageResult(
          // `Row` is a deliberately minimal projection (`_id` + sort value); the helper only
          // reads those two fields off the limit+1 window when it emits the next cursor.
          matched.slice(0, pageSize + 1) as unknown as BaseEntity[],
          pageSize,
          undefined,
          cursorSort,
        );
        visited.push(...page.items.map((r) => r._id));
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return visited;
    }

    const TIE_ROWS: Row[] = [
      { _id: "a", createdAt: "2026-01-03" },
      { _id: "b", createdAt: "2026-01-03" },
      { _id: "c", createdAt: "2026-01-03" },
      { _id: "d", createdAt: "2026-01-02" },
      { _id: "e", createdAt: "2026-01-02" },
      { _id: "f", createdAt: "2026-01-02" },
      { _id: "g", createdAt: "2026-01-01" },
      { _id: "h", createdAt: "2026-01-01" },
    ];

    it("keyset round-trip (desc) visits every row exactly once despite duplicate sort values", async () => {
      const visited = await walkKeyset(TIE_ROWS, 3, { createdAt: -1 });
      expect(new Set(visited).size).toBe(visited.length);
      expect([...visited].sort()).toEqual(TIE_ROWS.map((r) => r._id).sort());
    });

    it("keyset round-trip (asc) visits every row exactly once despite duplicate sort values", async () => {
      const visited = await walkKeyset(TIE_ROWS, 3, { createdAt: 1 });
      expect(new Set(visited).size).toBe(visited.length);
      expect([...visited].sort()).toEqual(TIE_ROWS.map((r) => r._id).sort());
    });

    it("keyset round-trip preserves the emitted page order (desc ties are _id-descending)", async () => {
      const visited = await walkKeyset(TIE_ROWS, 3, { createdAt: -1 });
      expect(visited).toEqual(["c", "b", "a", "f", "e", "d", "h", "g"]);
    });
  });

  describe("SqlQueryBuilder prepared list plan", () => {
    const posts = sqliteTable("posts", {
      _id: text("_id").primaryKey(),
      status: text("status"),
      createdAt: text("createdAt"),
      tenantId: text("tenantId"),
    });

    function compiledCore(dialectSql: (sqlText: string, params: readonly unknown[]) => unknown[]) {
      const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
      const noted: Array<{
        order: readonly { name: string; direction: "asc" | "desc" }[];
        equality: readonly string[];
      }> = [];
      const select = vi.fn();
      const core = createReadCore({
        db: { select },
        getTable: () => posts,
        executeCompiled: async (sqlText, params) => {
          calls.push({ sql: sqlText, params });
          return dialectSql(sqlText, params);
        },
        noteListSort: (_collection, order, equality) => {
          noted.push({ order, equality });
        },
      });
      return { core, calls, noted, select };
    }

    it("binds the admin list shape and skips Drizzle", async () => {
      const { core, calls, noted, select } = compiledCore(() => [
        { _id: "1", status: "publish", createdAt: "2026-01-01", tenantId: "global" },
      ]);
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      const res = await qb
        .where({ tenantId: "global" } as never)
        .sort("createdAt", "desc")
        .paginate({ page: 1, pageSize: 50 })
        .execute();
      if (!res.success) throw new Error("expected success");
      expect(select).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toBe(
        'SELECT "_id", "status", "createdAt", "tenantId" FROM "posts" WHERE "tenantId" = ? ORDER BY "createdAt" DESC, "_id" DESC LIMIT ? OFFSET ?',
      );
      expect(calls[0].params).toEqual(["global", 50, 0]);
      expect(noted[0]?.order).toEqual([
        { name: "createdAt", direction: "desc" },
        { name: "_id", direction: "desc" },
      ]);
      expect(noted[0]?.equality).toEqual(["tenantId"]);
      expect(calls[0].sql.includes("global")).toBe(false);
    });

    it("reuses the SQL text when only the bound value changes", async () => {
      const { core, calls } = compiledCore(() => []);
      const first = new SqlQueryBuilder(core, "posts", POSTGRES_DIALECT);
      await first
        .where({ tenantId: "a" } as never)
        .sort("createdAt", "desc")
        .paginate({ page: 1, pageSize: 50 })
        .execute();
      const second = new SqlQueryBuilder(core, "posts", POSTGRES_DIALECT);
      await second
        .where({ tenantId: "b" } as never)
        .sort("createdAt", "desc")
        .paginate({ page: 2, pageSize: 50 })
        .execute();
      expect(calls[0].sql).toBe(calls[1].sql);
      expect(calls[0].sql).toContain('WHERE "tenantId" = $1');
      expect(calls[0].sql).toContain("LIMIT $2 OFFSET $3");
      expect(calls[0].params).toEqual(["a", 50, 0]);
      expect(calls[1].params).toEqual(["b", 50, 50]);
    });

    it("keeps JSON filters on Drizzle", async () => {
      const { core, calls, select } = compiledCore(() => []);
      const chain = chainFrom([]);
      select.mockImplementation(() => ({ from: () => chain }));
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      await qb.where({ title: "Hello" } as never).execute();
      expect(calls).toHaveLength(0);
      expect(select).toHaveBeenCalled();
    });

    it("compiles count for the same equality", async () => {
      const { core, calls, select } = compiledCore(() => [{ count: 12 }]);
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      const res = await qb.where({ status: "publish" } as never).count();
      if (!res.success) throw new Error("expected success");
      expect(res.data).toBe(12);
      expect(select).not.toHaveBeenCalled();
      expect(calls[0].sql).toBe('SELECT count(*) AS count FROM "posts" WHERE "status" = ?');
      expect(calls[0].params).toEqual(["publish"]);
    });

    it("compiles findOne with LIMIT 1 on physical equality", async () => {
      const { core, calls, select } = compiledCore(() => [
        { _id: "42", status: "draft", createdAt: "2026-01-01", tenantId: "global" },
      ]);
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      const res = await qb.where({ _id: "42" } as never).findOne();
      if (!res.success) throw new Error("expected success");
      expect(res.data).toEqual({
        _id: "42",
        status: "draft",
        createdAt: "2026-01-01",
        tenantId: "global",
      });
      expect(select).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain('WHERE "_id" = ?');
      expect(calls[0].sql).toContain("LIMIT ?");
      expect(calls[0].params).toEqual(["42", 1]);
    });

    it("compiles exists with LIMIT 1 on physical equality", async () => {
      const { core, calls, select } = compiledCore(() => [{ _id: "42" }]);
      const qb = new SqlQueryBuilder(core, "posts", SQLITE_DIALECT);
      const res = await qb.where({ _id: "42" } as never).exists();
      if (!res.success) throw new Error("expected success");
      expect(res.data).toBe(true);
      expect(select).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain('WHERE "_id" = ?');
      expect(calls[0].sql).toContain("LIMIT ?");
      expect(calls[0].params).toEqual(["42", 1]);
    });
  });
});
