/**
 * @file tests/unit/databases/sql-query-builder-operators.test.ts
 * @description Unit tests for SqlQueryBuilder operators, guards, empty filters, and dialect parity.
 *
 * Features:
 * - Refuses function-based where conditions and MongoDB-style object operators in where()
 * - Treats prototype keys (`constructor`/`__proto__`) as JSON fields, never columns
 * - Compiles whereIn / whereNotIn / whereNull / whereNotNull / whereBetween / search
 * - Keeps empty IN arrays and dynamic JSON fields on the Drizzle fallback
 * - Pins dialect quoting, parameter placeholders, LIKE/ILIKE, and capability flags
 * - Verifies keyset compilation, projection, tenant isolation, and date-column coercion
 */

import { describe, expect, it, vi } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect, sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import {
  MARIADB_DIALECT,
  POSTGRES_DIALECT,
  SqlQueryBuilder,
  SQLITE_DIALECT,
  readCount,
} from "@src/databases/core/sql-query-builder";
import { mergeKeysetFilter } from "@src/databases/core/page-utils";
import type { BaseEntity } from "@src/databases/db-interface";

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
      qb.whereIn("category" as unknown as keyof TestArticle, ["tech", "news"] as unknown as never);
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

      qb.applyFilterAndOptions({ $and: [{ status: "published" }, { category: "news" }] } as never, {
        limit: 10,
      });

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
